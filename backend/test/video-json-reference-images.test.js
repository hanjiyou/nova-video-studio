'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),http=require('node:http'),os=require('node:os');
const {randomUUID,createHash}=require('node:crypto');
const rules=require('../connections/video-rules'),policy=require('../tasks/video-policy'),driver=require('../plugins/opensosen-video');
const {buildRequestInit}=require('../plugin-runtime/request-body');
const Database=require('better-sqlite3'),{migrateDatabase}=require('../storage/migrations'),{createConnectionService}=require('../connections/service');
const {snapshotFor,validateCapability}=require('../tasks/workbench-input');
const {start}=require('./support/desktop-http-runtime.cjs');
const PROFILE=rules.JSON_REFERENCE_DRIVER,MODEL='fixture-video-json-candidate',KEY='synthetic-json-reference-key';
const auth={provider:'opensosen',protocol:'openai',baseUrl:rules.RULES.baseUrl,connectionVersionId:randomUUID(),apiKey:KEY};
const media=name=>fs.readFileSync(path.join(__dirname,'fixtures/workbench-v1',name));
const image=(name='reference-a.png')=>({bytes:media(name),asset:{assetId:randomUUID(),kind:'image',mimeType:name.endsWith('.png')?'image/png':'image/jpeg'}});
function candidate({reference=image(),model=MODEL,rule:override,parameters={seconds:2},authorize=true}={}){
  const configuration={...rules.RULES,models:{...rules.RULES.models,[model]:{profile:PROFILE}}};
  const rule=override||rules.videoRule(model,auth,configuration);
  const inputs=[{assetId:reference.asset.assetId,position:0,role:'reference'}];
  const snapshot={mode:'video.single_reference',model,prompt:'Synthetic sea breeze',parameters,inputAssets:inputs,connectionVersionId:auth.connectionVersionId};
  const context={...auth,...snapshot,fields:{prompt:snapshot.prompt},inputAssets:inputs.map(item=>({...item,mimeType:reference.asset.mimeType}))};
  const capability={id:randomUUID(),provider:auth.provider,base_url:auth.baseUrl,protocol:auth.protocol,model,mode:snapshot.mode,
    evidence_level:'unverified',evidence_version:'json-reference-candidate-v1',parameters_json:JSON.stringify(rule),
    evidence_json:JSON.stringify({submissionPolicy:'configured-video-profile-v1',configuredProtocol:PROFILE,submissionEnabled:true})};
  if(authorize)policy.authorizeContext(context,snapshot,auth,capability);
  return {rule,snapshot,context,capability,reference,readAsset:id=>{assert.equal(id,reference.asset.assetId);return reference;}};
}
test('JSON reference profile is registered but no default or existing model selects it',()=>{
  assert.equal(rules.RULES.videoDefaults.profile,rules.DRIVER);
  assert.ok(rules.RULES.profiles[PROFILE]);
  assert.equal(Object.values(rules.RULES.models).some(rule=>rule.profile===PROFILE),false);
  assert.equal(rules.videoRule(MODEL,auth).profile,rules.DRIVER);
  assert.equal(rules.videoRule('doubao-seedance-2.0-mini',auth),null);
});
test('explicit JSON profile freezes historical geometry and cannot authorize text or size fields',()=>{
  const f=candidate();assert.ok(f.rule);assert.equal(policy.isAuthorizedContext(f.context),true);
  assert.equal(f.capability.evidence_level,'unverified');assert.equal(f.rule.referenceAspectRatio,'16:9');assert.equal(f.rule.referenceResolution,'720p');
  assert.equal(f.rule.sendSize,false);assert.equal(f.rule.defaultSize,null);assert.deepEqual(f.rule.modes,['video.single_reference']);
  assert.equal(rules.validParameters(f.rule,{seconds:2,size:'1280x720'},'video.single_reference'),false);
  assert.equal(rules.validParameters(f.rule,{seconds:2},'video.text'),false);
  for(const patch of [{referenceAspectRatio:'9:16'},{referenceResolution:'1080p'},{sendSize:true},{modes:['video.text'],referenceLimits:{'video.text':{min:0,max:0}}}])assert.equal(rules.validRule({...f.rule,...patch}),false);
  assert.equal(rules.videoRule(MODEL,auth,{...rules.RULES,models:{[MODEL]:{...rules.RULES.videoDefaults,profile:PROFILE}}}),null,'Explicit old sendSize settings cannot silently become fixed JSON geometry');
  const other=candidate({model:'fixture-video-json-another'});assert.equal(other.rule.profile,PROFILE);assert.equal(driver.buildSubmit(other.context).json.model,'fixture-video-json-another');
});
test('explicit profile selection adds its own unverified capability without rewriting older capability rows',async t=>{
  const directory=fs.mkdtempSync(path.join(os.tmpdir(),'nova-json-reference-cap-')),db=new Database(path.join(directory,'tasks.sqlite'));
  await migrateDatabase({db,dbPath:db.name});
  t.after(()=>{delete rules.RULES.models[MODEL];db.close();const resolved=path.resolve(directory);assert.ok(resolved.startsWith(path.resolve(os.tmpdir())+path.sep));fs.rmSync(resolved,{recursive:true,force:true,maxRetries:4});});
  const vault={store:()=>randomUUID(),read:()=>KEY,state:()=> 'ready'};
  let service=createConnectionService({db,vault,fetchImpl:async()=>Response.json({data:[]})});
  const connection=service.save({baseUrl:auth.baseUrl,apiKey:KEY}),before=db.prepare('SELECT * FROM model_capabilities ORDER BY id').all();
  rules.RULES.models[MODEL]={profile:PROFILE};
  service=createConnectionService({db,vault,fetchImpl:async()=>Response.json({data:[]})});
  const cap=db.prepare('SELECT * FROM model_capabilities WHERE model=? AND mode=?').get(MODEL,'video.single_reference');
  assert.ok(cap);assert.equal(cap.evidence_level,'unverified');assert.equal(JSON.parse(cap.evidence_json).applicationVerified,false);
  assert.equal(JSON.parse(cap.parameters_json).profile,PROFILE);
  for(const row of before)assert.deepEqual(db.prepare('SELECT * FROM model_capabilities WHERE id=?').get(row.id),row);
  const f=candidate(),input={...f.snapshot,localRequestId:randomUUID(),connectionVersionId:connection.connectionVersionId,capabilityVersionId:cap.id};
  const snapshot=snapshotFor(input,'1.1.0',cap),currentAuth=service.getAuth(connection.connectionVersionId);
  assert.equal(validateCapability(db,snapshot,currentAuth).id,cap.id);
  const context={...currentAuth,...snapshot,fields:{prompt:snapshot.prompt},inputAssets:f.context.inputAssets};
  policy.authorizeContext(context,snapshot,currentAuth,cap);assert.equal(driver.buildSubmit(context).encoding,PROFILE);
});
for(const name of ['reference-a.png','reference-single.jpg'])test('JSON host encodes original '+name+' bytes with numeric duration and exact historical keys',()=>{
  const f=candidate({reference:image(name)}),descriptor=driver.buildSubmit(f.context);
  assert.equal(descriptor.encoding,PROFILE);assert.deepEqual(Object.keys(descriptor.json),['model','prompt','duration','aspect_ratio','resolution']);
  assert.deepEqual(descriptor.references,[{assetId:f.reference.asset.assetId,mimeType:f.reference.asset.mimeType}]);
  assert.equal(JSON.stringify(descriptor).includes('base64'),false,'Driver never obtains image bytes or media URLs');
  const init=buildRequestInit(descriptor,f.context,f.readAsset),body=JSON.parse(init.body);
  assert.equal(init.method,'POST');assert.equal(init.redirect,'manual');assert.equal(init.headers['Content-Type'],'application/json');assert.equal(init.headers.Authorization,'Bearer '+KEY);
  assert.deepEqual(Object.keys(body),['model','prompt','duration','aspect_ratio','resolution','reference_images']);
  assert.equal(body.model,MODEL);assert.equal(body.duration,2);assert.equal(typeof body.duration,'number');assert.equal(body.aspect_ratio,'16:9');assert.equal(body.resolution,'720p');
  assert.deepEqual(Buffer.from(body.reference_images[0].url.split(',')[1],'base64'),f.reference.bytes);
  assert.ok(body.reference_images[0].url.startsWith('data:'+f.reference.asset.mimeType+';base64,'));
  assert.equal(JSON.stringify(f.snapshot).includes('base64'),false);assert.equal(JSON.stringify(f.capability).includes('base64'),false);
});
test('JSON descriptor and host reject tampering, foreign assets, MIME spoofing, arbitrary URLs and lost authorization',()=>{
  const f=candidate(),descriptor=driver.buildSubmit(f.context);
  const rejects=request=>assert.throws(()=>buildRequestInit(request,f.context,f.readAsset),{code:'INPUT_INVALID'});
  for(const patch of [{body:{}},{parts:[]},{url:'https://other.invalid/v1/videos'},{headers:{'Content-Type':'application/json'}},
    {json:{...descriptor.json,duration:'2'}},{json:{...descriptor.json,aspect_ratio:'9:16'}},{json:{...descriptor.json,resolution:'1080p'}},
    {json:{...descriptor.json,reference_images:[{url:'https://untrusted.invalid/image.png'}]}},{references:[{assetId:randomUUID(),mimeType:'image/png'}]},
    {references:[{...descriptor.references[0],url:'https://untrusted.invalid/image.png'}]},{references:[{...descriptor.references[0],mimeType:'image/jpeg'}]},
    {references:[descriptor.references[0],descriptor.references[0]]}])rejects({...descriptor,...patch});
  assert.throws(()=>buildRequestInit(descriptor,{...f.context},f.readAsset),{code:'INPUT_INVALID'},'Copied contexts cannot borrow frozen capability authority');
  assert.throws(()=>buildRequestInit(descriptor,f.context,()=>({...f.reference,bytes:Buffer.from('not image bytes')})),{code:'INPUT_INVALID'});
  assert.throws(()=>buildRequestInit(descriptor,f.context,()=>({...f.reference,asset:{...f.reference.asset,mimeType:'image/jpeg'}})),{code:'INPUT_INVALID'});
  const unverified=candidate({authorize:false});assert.throws(()=>driver.buildSubmit(unverified.context));
});
test('frozen multipart and JSON capability contexts retain their original formats without mutating each other',()=>{
  const json=candidate(),{modeProfiles,...multipartRule}=rules.videoRule(MODEL,auth),old=candidate({rule:multipartRule,authorize:false});
  old.capability.evidence_json=JSON.stringify({submissionPolicy:'configured-video-profile-v1',configuredProtocol:rules.DRIVER,submissionEnabled:true});
  policy.authorizeContext(old.context,old.snapshot,auth,old.capability);assert.equal(policy.isAuthorizedContext(old.context),true);
  assert.equal(driver.buildSubmit(old.context).encoding,'multipart');assert.equal(driver.buildSubmit(json.context).encoding,PROFILE);
  assert.equal(driver.buildSubmit(old.context).encoding,'multipart');
  const first=buildRequestInit(driver.buildSubmit(old.context),old.context,old.readAsset);
  assert.ok(first.body instanceof FormData);assert.equal(first.body.get('seconds'),'2');assert.equal(first.body.has('size'),false);
  assert.equal(first.body.get('input_reference').type,'image/png');assert.equal(Object.hasOwn(first.headers,'Content-Type'),false);
});
test('actual loopback receives JSON reference_images bytes and leaves original multipart wire unchanged',{timeout:10000},async t=>{
  const f=candidate(),calls=[];
  const server=http.createServer(async(req,res)=>{
    const chunks=[];for await(const chunk of req)chunks.push(chunk);const raw=Buffer.concat(chunks);
    calls.push({method:req.method,path:req.url,contentType:req.headers['content-type'],body:JSON.parse(raw.toString('utf8'))});
    res.writeHead(200,{'content-type':'application/json'});res.end('{"id":"synthetic-json-reference-id"}');
  });
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(()=>{server.closeAllConnections();return new Promise(resolve=>server.close(resolve));});
  const request=driver.buildSubmit(f.context),init=buildRequestInit(request,f.context,f.readAsset);
  const response=await fetch('http://127.0.0.1:'+server.address().port+'/v1/videos',init);
  assert.equal((await response.json()).id,'synthetic-json-reference-id');assert.equal(calls.length,1);
  assert.equal(calls[0].method,'POST');assert.equal(calls[0].path,'/v1/videos');assert.equal(calls[0].contentType,'application/json');
  const wire=calls[0].body;assert.equal(wire.duration,2);assert.equal(wire.reference_images.length,1);
  assert.equal(createHash('sha256').update(Buffer.from(wire.reference_images[0].url.split(',')[1],'base64')).digest('hex'),createHash('sha256').update(f.reference.bytes).digest('hex'));
});
test('protected HTTP task submits JSON once and persists references without embedding generated data URLs',{timeout:20000},async t=>{
  const directory=fs.mkdtempSync(path.join(os.tmpdir(),'nova-json-reference-http-')),original=media('reference-a.png'),calls=[];
  const server=http.createServer(async(req,res)=>{
    res.setHeader('content-type','application/json');
    if(req.url==='/v1/models'){res.end(JSON.stringify({data:[{id:MODEL,supported_endpoint_types:['video-generation']}]}));return;}
    if(req.url==='/api/pricing'){res.end('{"data":[]}');return;}
    if(req.method==='POST'&&req.url==='/v1/videos'){
      const chunks=[];for await(const chunk of req)chunks.push(chunk);
      calls.push({contentType:req.headers['content-type'],body:JSON.parse(Buffer.concat(chunks).toString('utf8'))});
      res.end('{"id":"synthetic-json-http-original"}');return;
    }
    res.end('{"status":"queued"}');
  });
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  const runtime=await start(directory,{opensosenOrigin:'http://127.0.0.1:'+server.address().port,videoModels:{[MODEL]:{profile:PROFILE}}});
  t.after(async()=>{await runtime.stop();server.closeAllConnections();await new Promise(resolve=>server.close(resolve));const resolved=path.resolve(directory);assert.ok(resolved.startsWith(path.resolve(os.tmpdir())+path.sep));fs.rmSync(resolved,{recursive:true,force:true,maxRetries:4});});
  const connection=await runtime.saveConnection({baseUrl:auth.baseUrl,apiKey:KEY});
  const catalog=await(await runtime.request('/api/nova/connections/'+connection.connectionId+'/models')).json();
  const cap=catalog.capabilities.find(value=>value.model===MODEL&&value.mode==='video.single_reference'&&value.configurationCurrent);
  assert.ok(cap);assert.equal(cap.evidenceLevel,'unverified');assert.equal(cap.parameters.referenceAspectRatio,'16:9');assert.equal(cap.parameters.referenceResolution,'720p');
  const imported=await runtime.request('/api/nova/assets/import',{method:'POST',headers:{'content-type':'image/png'},body:original});assert.equal(imported.status,201);
  const assetId=(await imported.json()).asset.assetId;
  const input={localRequestId:randomUUID(),connectionVersionId:connection.connectionVersionId,capabilityVersionId:cap.capabilityVersionId,
    mode:'video.single_reference',model:MODEL,prompt:'Synthetic JSON HTTP request',parameters:{seconds:2},inputAssets:[{assetId,position:0,role:'reference'}]};
  const submit=()=>runtime.request('/api/nova/workbench/tasks',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(input)});
  const accepted=await submit();assert.equal(accepted.status,202);const id=(await accepted.json()).taskId;
  let dto;for(let attempt=0;attempt<100;attempt++){dto=await(await runtime.request('/api/nova/tasks/'+id)).json();if(dto.status==='remote_queued')break;await new Promise(resolve=>setTimeout(resolve,15));}
  assert.equal(dto.status,'remote_queued');assert.equal(dto.upstreamTaskId,'synthetic-json-http-original');
  assert.equal((await(await submit()).json()).taskId,id);assert.equal(calls.length,1);assert.equal(calls[0].contentType,'application/json');
  const body=calls[0].body;assert.equal(body.duration,2);assert.equal(JSON.stringify(body).includes(assetId),false);
  assert.deepEqual(Buffer.from(body.reference_images[0].url.split(',')[1],'base64'),original);
  const db=new Database(path.join(directory,'tasks.sqlite'));
  try{
    const stored=db.prepare('SELECT request_json,input_snapshot_json,task_error_json FROM tasks WHERE id=?').get(id),events=db.prepare('SELECT payload_json FROM task_events WHERE task_id=?').all(id);
    for(const value of [stored,events,dto]){assert.equal(JSON.stringify(value).includes('data:image/'),false);assert.equal(JSON.stringify(value).includes(original.toString('base64')),false);}
    assert.equal(JSON.parse(stored.input_snapshot_json).inputAssets[0].assetId,assetId);
  }finally{db.close();}
});

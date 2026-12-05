'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),http=require('node:http'),os=require('node:os');
const {randomUUID}=require('node:crypto'),Database=require('better-sqlite3');
const rules=require('../connections/video-rules'),policy=require('../tasks/video-policy'),driver=require('../plugins/opensosen-video');
const {buildRequestInit}=require('../plugin-runtime/request-body'),{start}=require('./support/desktop-http-runtime.cjs');
const MODEL='fixture-video-image-dynamic',OLD='fixture-video-frozen-multipart',PREVIOUS='fixture-video-frozen-reference',OLD_IMAGE='fixture-video-frozen-image';
const KEY='synthetic-image-string-key',MODE='video.single_reference',PROFILE=rules.JSON_IMAGE_SIZE_DRIVER;
const auth={provider:'opensosen',protocol:'openai',baseUrl:'https://newapi.opensosen.cn/v1',connectionVersionId:randomUUID(),apiKey:KEY};
const media=name=>fs.readFileSync(path.join(__dirname,'fixtures/workbench-v1',name));
function fixture({name='reference-a.png',rule=rules.videoRule(MODEL,auth),parameters={seconds:2},mode=MODE,authorize=true}={}){
  const reference={bytes:media(name),asset:{assetId:randomUUID(),kind:'image',mimeType:name.endsWith('.png')?'image/png':'image/jpeg'}};
  const inputAssets=[{assetId:reference.asset.assetId,position:0,role:'reference'}];
  const snapshot={model:MODEL,mode,prompt:'Synthetic original image',connectionVersionId:auth.connectionVersionId,parameters,inputAssets};
  const context={...auth,...snapshot,fields:{prompt:snapshot.prompt},inputAssets:inputAssets.map(item=>({...item,mimeType:reference.asset.mimeType}))};
  const capability={id:randomUUID(),provider:auth.provider,base_url:auth.baseUrl,protocol:auth.protocol,model:MODEL,mode,
    evidence_level:'unverified',evidence_version:rules.RULES.version,parameters_json:JSON.stringify(rule),
    evidence_json:JSON.stringify({submissionPolicy:'configured-video-profile-v1',configuredProtocol:rule.profile,submissionEnabled:rule.submissionEnabled,applicationVerified:false,sourceIds:[]})};
  if(authorize)policy.authorizeContext(context,snapshot,auth,capability);
  return {reference,snapshot,context,capability,rule,readAsset:id=>{assert.equal(id,reference.asset.assetId);return reference;}};
}
function cleanup(directory){assert.ok(path.resolve(directory).startsWith(path.resolve(os.tmpdir())+path.sep));fs.rmSync(directory,{recursive:true,force:true,maxRetries:5});}
async function until(fn){const deadline=Date.now()+25000;while(Date.now()<deadline){const value=await fn();if(value)return value;await new Promise(resolve=>setTimeout(resolve,25));}throw Error('Synthetic image-string task timed out');}

test('only the default single-image mode selects fixed-size image-string; exact profiles and other modes keep their protocols',()=>{
  assert.equal(Object.hasOwn(rules.RULES.models,MODEL),false);
  assert.notEqual(rules.RULES.version,'video-profiles-20261120-v2');
  const raw=rules.videoRule(MODEL,auth),single=rules.ruleForMode(raw,MODE);
  assert.equal(raw.profile,rules.DRIVER);assert.equal(single.profile,PROFILE);
  assert.equal(single.referenceSize,'1280x720');
  assert.equal(single.sendSize,false);assert.equal(single.defaultSize,null);assert.deepEqual(single.sizes,[]);
  assert.deepEqual(single.referenceLimits,{[MODE]:{min:1,max:1}});
  for(const mode of ['video.text','video.dual_reference','video.multi_reference'])assert.equal(rules.ruleForMode(raw,mode).profile,rules.DRIVER);
  assert.equal(rules.validParameters(raw,{seconds:2,size:'1280x720'},MODE),false);
  assert.equal(rules.validParameters(raw,{seconds:2},MODE),true);
  for(const model of Object.keys(rules.RULES.models)){
    const exact=rules.videoRule(model,auth);if(exact)assert.equal(rules.ruleForMode(exact,MODE).profile,rules.DRIVER);
  }
  const exact=rules.videoRule(MODEL,auth,{...rules.RULES,models:{[MODEL]:{profile:rules.DRIVER}}});
  assert.equal(Object.hasOwn(exact,'modeProfiles'),false);assert.equal(rules.ruleForMode(exact,MODE).profile,rules.DRIVER);
  const explicit=rules.videoRule(MODEL,auth,{...rules.RULES,models:{[MODEL]:{profile:PROFILE}}});
  assert.ok(explicit);assert.equal(explicit.profile,PROFILE);assert.equal(explicit.sendSize,false);
  assert.equal(rules.videoRule('doubao-seedance-2.0-mini',auth),null);
  for(const scope of [{...auth,baseUrl:'https://custom.invalid/v1'},{...auth,provider:'openai-compatible'},{...auth,protocol:'anthropic'}])assert.equal(rules.videoRule(MODEL,scope),null);
});

test('malformed mode maps fail closed and frozen rules contain all effective mode settings',()=>{
  const raw=rules.videoRule(MODEL,auth),single=rules.ruleForMode(raw,MODE);
  for(const modeProfiles of [null,[],{[MODE]:'missing-driver'},{'video.unknown':single},{[MODE]:{...single,sendSize:true}},
    {[MODE]:{...single,modeProfiles:{}}},{[MODE]:{...single,modes:['video.text']}},
    {[MODE]:{...single,referenceSize:'720x1280'}},{[MODE]:{...single,referenceSize:undefined}},
    {[MODE]:{...single,referenceAspectRatio:'16:9'}},{[MODE]:{...single,referenceResolution:'720p'}}]){
    const malformed={...raw,modeProfiles};assert.equal(rules.validRule(malformed),false);assert.equal(rules.ruleForMode(malformed,MODE),null);
    assert.equal(policy.frozenRule(fixture({rule:malformed,authorize:false}).capability),null);
  }
  for(const modeProfiles of [null,[],{[MODE]:'missing-driver'},{'video.unknown':PROFILE}])assert.equal(rules.videoRule(MODEL,auth,{...rules.RULES,videoDefaults:{...rules.RULES.videoDefaults,modeProfiles}}),null);
  assert.equal(rules.ruleForMode(raw,'video.unknown'),null);
  const f=fixture(),before=JSON.parse(f.capability.parameters_json),original={...rules.RULES.profiles[PROFILE]};
  try{
    rules.RULES.profiles[PROFILE].sendSize=true;
    assert.equal(policy.contextRule(f.context).profile,rules.DRIVER,'WeakMap owns the original composite envelope');
    assert.deepEqual(policy.contextRule(f.context),before);
    assert.equal(driver.buildSubmit(f.context).encoding,PROFILE,'Frozen mode rule does not re-resolve current profile config');
  }finally{Object.assign(rules.RULES.profiles[PROFILE],original);}
});

for(const name of ['reference-a.png','reference-single.jpg'])test('host sends only model/prompt/duration/size/image with unchanged original '+name,()=>{
  const f=fixture({name}),descriptor=driver.buildSubmit(f.context),init=buildRequestInit(descriptor,f.context,f.readAsset),body=JSON.parse(init.body);
  assert.equal(descriptor.encoding,PROFILE);assert.deepEqual(Object.keys(descriptor.json),['model','prompt','duration','size']);
  assert.deepEqual(descriptor.references,[{assetId:f.reference.asset.assetId,mimeType:f.reference.asset.mimeType}]);
  assert.equal(JSON.stringify(descriptor).includes('base64'),false);
  assert.equal(init.method,'POST');assert.equal(init.redirect,'manual');assert.equal(init.headers['Content-Type'],'application/json');assert.equal(init.headers.Authorization,'Bearer '+KEY);
  assert.deepEqual(Object.keys(body),['model','prompt','duration','size','image']);assert.equal(body.model,MODEL);assert.equal(body.prompt,f.snapshot.prompt);assert.equal(body.duration,2);assert.equal(typeof body.duration,'number');
  assert.equal(body.size,'1280x720');
  assert.equal(typeof body.image,'string');assert.ok(body.image.startsWith('data:'+f.reference.asset.mimeType+';base64,'));
  assert.deepEqual(Buffer.from(body.image.split(',')[1],'base64'),f.reference.bytes);
  for(const value of [f.snapshot,f.capability,descriptor])assert.equal(JSON.stringify(value).includes('data:image/'),false);
});

test('host rejects payload/URL injection, foreign assets, MIME spoofing, scope changes and copied authorization',()=>{
  const f=fixture(),descriptor=driver.buildSubmit(f.context);
  const {size,...withoutSize}=descriptor.json;
  for(const patch of [{body:{}},{parts:[]},{method:'GET'},{encoding:'json'},{encoding:'multipart'},{encoding:rules.JSON_IMAGE_DRIVER}, {url:'https://custom.invalid/v1/videos'},{auth:{connectionVersionId:randomUUID()}},
    {headers:{'Content-Type':'application/json'}},{json:{...descriptor.json,duration:'2'}},{json:{...descriptor.json,model:'other-video'}},
    {json:{...descriptor.json,prompt:'other intent'}},{json:{...descriptor.json,image:'https://untrusted.invalid/image.png'}},
    {json:{...descriptor.json,image:{url:'data:image/png;base64,fake'}}},{json:{...descriptor.json,aspect_ratio:'16:9'}},
    {json:{...descriptor.json,resolution:'720p'}},{json:{...descriptor.json,size:'720x1280'}},{json:{...descriptor.json,size:null}},
    {json:{...descriptor.json,size:1280}},{json:withoutSize},
    {references:[]},{references:[...descriptor.references,...descriptor.references]},
    {references:[{...descriptor.references[0],assetId:randomUUID()}]},{references:[{...descriptor.references[0],mimeType:'image/jpeg'}]},
    {references:[{...descriptor.references[0],url:'https://untrusted.invalid/image.png'}]}])
    assert.throws(()=>buildRequestInit({...descriptor,...patch},f.context,f.readAsset),{code:'INPUT_INVALID'});
  assert.throws(()=>buildRequestInit(descriptor,{...f.context},f.readAsset),{code:'INPUT_INVALID'});
  for(const read of [()=>({...f.reference,bytes:Buffer.from('not a PNG')}),()=>({...f.reference,asset:{...f.reference.asset,assetId:randomUUID()}}),
    ()=>({...f.reference,asset:{...f.reference.asset,mimeType:'image/jpeg'}}),()=>({...f.reference,asset:{...f.reference.asset,kind:'video'}})])
    assert.throws(()=>buildRequestInit(descriptor,f.context,read),{code:'INPUT_INVALID'});
  for(const patch of [{baseUrl:'https://custom.invalid/v1'},{provider:'other'},{protocol:'anthropic'}]){
    const scoped=fixture();Object.assign(scoped.context,patch);assert.throws(()=>buildRequestInit(driver.buildSubmit(scoped.context),scoped.context,scoped.readAsset),{code:'INPUT_INVALID'});
  }
  assert.throws(()=>driver.buildSubmit(fixture({authorize:false}).context));
  for(const parameters of [{seconds:2,size:'1280x720'},{seconds:2,aspect_ratio:'16:9'},{seconds:2,resolution:'720p'},{seconds:'2'}])assert.equal(policy.isAuthorizedContext(fixture({parameters}).context),false);
  for(const inputs of [[],[f.context.inputAssets[0],f.context.inputAssets[0]]])assert.equal(rules.validReferences(f.rule,MODE,inputs),false);
});

test('v3 image-string snapshots retain their original four-field JSON without size',()=>{
  const raw=rules.videoRule(MODEL,auth),single=rules.ruleForMode(raw,MODE),{referenceSize,...withoutSize}=single;
  const old={...raw,modeProfiles:{[MODE]:{...withoutSize,profile:rules.JSON_IMAGE_DRIVER,driver:rules.JSON_IMAGE_DRIVER}}};
  const f=fixture({rule:old,authorize:false});f.capability.evidence_version='video-profiles-20261205-v3';
  const before=JSON.stringify(f.capability);
  policy.authorizeContext(f.context,f.snapshot,auth,f.capability);
  assert.equal(policy.allows(f.capability,f.snapshot,auth),true);
  const descriptor=driver.buildSubmit(f.context),body=JSON.parse(buildRequestInit(descriptor,f.context,f.readAsset).body);
  assert.equal(descriptor.encoding,rules.JSON_IMAGE_DRIVER);assert.deepEqual(Object.keys(body),['model','prompt','duration','image']);
  assert.deepEqual(Buffer.from(body.image.split(',')[1],'base64'),f.reference.bytes);assert.equal(JSON.stringify(f.capability),before);
  assert.throws(()=>buildRequestInit({...descriptor,json:{...descriptor.json,size:'1280x720'}},f.context,f.readAsset),{code:'INPUT_INVALID'});
  assert.equal(rules.validRule({...old,modeProfiles:{[MODE]:{...old.modeProfiles[MODE],referenceSize:'1280x720'}}}),false);
});

test('old multipart snapshots execute unchanged alongside current mode defaults',()=>{
  const {modeProfiles,...old}=rules.videoRule(MODEL,auth),f=fixture({rule:old});
  f.capability.evidence_version='video-profiles-20261120-v2';
  assert.equal(policy.allows(f.capability,f.snapshot,auth),true);assert.equal(driver.buildSubmit(f.context).encoding,'multipart');
  assert.equal(policy.allowsNewSubmission(f.snapshot,auth),true);
  const current=fixture();assert.equal(policy.allowsNewSubmission(current.snapshot,auth),true);
  assert.ok(buildRequestInit(driver.buildSubmit(f.context),f.context,f.readAsset).body instanceof FormData);
});

test('protected default HTTP single-image task, old frozen profiles and rejections preserve one POST per intent through restart',{timeout:90000},async t=>{
  const directory=fs.mkdtempSync(path.join(os.tmpdir(),'nova-image-string-http-')),calls=[],video=fs.readFileSync(path.join(__dirname,'fixtures/b2/valid-video.mp4'));
  let allowComplete=false;
  const server=http.createServer(async(req,res)=>{
    if(req.url==='/v1/models'){res.setHeader('content-type','application/json');res.end(JSON.stringify({data:[MODEL,OLD,PREVIOUS,OLD_IMAGE].map(id=>({id,supported_endpoint_types:['video-generation']}))}));return;}
    if(req.url==='/api/pricing'){res.setHeader('content-type','application/json');res.end('{"data":[]}');return;}
    if(req.method==='POST'&&req.url==='/v1/videos'){
      const chunks=[];for await(const chunk of req)chunks.push(chunk);const raw=Buffer.concat(chunks),type=req.headers['content-type'];
      let body,original;
      if(type==='application/json')body=JSON.parse(raw.toString('utf8'));
      else{const form=await new Response(raw,{headers:{'content-type':type}}).formData();body={model:form.get('model'),prompt:form.get('prompt'),seconds:form.get('seconds')};original=Buffer.from(await form.get('input_reference').arrayBuffer());}
      const id='synthetic-image-original-'+(calls.filter(call=>call.method==='POST').length+1);calls.push({method:'POST',type,body,original,id});
      res.setHeader('content-type','application/json');
      if(body.prompt==='reject once'){res.statusCode=400;res.end('{"error":{"message":"synthetic rejection"}}');return;}
      res.end(JSON.stringify({id}));return;
    }
    calls.push({method:req.method,path:req.url});
    if(req.url.endsWith('/content')){res.setHeader('content-type','video/mp4');res.end(video);return;}
    res.setHeader('content-type','application/json');res.end(JSON.stringify({status:allowComplete?'completed':'in_progress',progress:allowComplete?100:10}));
  });
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));const options={opensosenOrigin:'http://127.0.0.1:'+server.address().port};
  let runtime=await start(directory,{...options,videoModels:{[OLD]:{profile:rules.DRIVER},[PREVIOUS]:{profile:rules.JSON_REFERENCE_DRIVER},[OLD_IMAGE]:{profile:rules.JSON_IMAGE_DRIVER}}});
  t.after(async()=>{await runtime.stop();server.closeAllConnections();await new Promise(resolve=>server.close(resolve));cleanup(directory);});
  const request=(route,body,method='POST')=>runtime.request(route,{method,headers:{'content-type':'application/json'},body:JSON.stringify(body)});
  assert.equal((await request('/api/nova/storage/settings/taskExecution',{value:{imageConcurrency:3,videoConcurrency:4,imageTimeoutSeconds:120,videoTimeoutSeconds:300},expectedRevision:0},'PUT')).status,200);
  const connection=await runtime.saveConnection({baseUrl:auth.baseUrl,apiKey:KEY}),prefix='/api/nova/connections/'+connection.connectionId;
  let catalog=await(await request(prefix+'/check',{connectionVersionId:connection.connectionVersionId,force:true})).json();
  const {revision,...display}=catalog.displaySettings;
  const displayed=await request(prefix+'/model-display',{connectionVersionId:connection.connectionVersionId,expectedRouteRevision:catalog.routeRevision,expectedRevision:revision,...display,videoModels:[MODEL,OLD,PREVIOUS,OLD_IMAGE],defaultVideoModel:MODEL},'PUT');
  assert.equal(displayed.status,200);catalog=await displayed.json();
  const cap=catalog.capabilities.find(item=>item.model===MODEL&&item.mode===MODE&&item.configurationCurrent);
  assert.ok(cap);assert.equal(cap.evidenceVersion,rules.RULES.version);assert.equal(cap.evidenceLevel,'unverified');assert.equal(cap.evidence.applicationVerified,false);
  assert.equal(rules.ruleForMode(cap.parameters,MODE).profile,PROFILE);assert.equal(rules.ruleForMode(cap.parameters,MODE).sendSize,false);
  assert.deepEqual(cap.parameters,catalog.videoRules[MODEL]);
  const oldImageCapability=catalog.capabilities.find(item=>item.model===OLD_IMAGE&&item.mode===MODE&&item.configurationCurrent);
  const oldImageCapabilityId=randomUUID(),historical=new Database(path.join(directory,'tasks.sqlite'));
  try{
    assert.equal(historical.prepare(`INSERT INTO model_capabilities(id,provider,base_url,model,mode,protocol,parameters_json,evidence_level,evidence_version,evidence_json,created_at)
      SELECT ?,provider,base_url,model,mode,protocol,parameters_json,evidence_level,?,evidence_json,created_at FROM model_capabilities WHERE id=?`).run(oldImageCapabilityId,'video-profiles-20261205-v3',oldImageCapability.capabilityVersionId).changes,1);
  }finally{historical.close();}
  const original=media('reference-a.png'),imported=await runtime.request('/api/nova/assets/import',{method:'POST',headers:{'content-type':'image/png'},body:original});assert.equal(imported.status,201);
  const assetId=(await imported.json()).asset.assetId;
  const make=model=>({localRequestId:randomUUID(),connectionVersionId:connection.connectionVersionId,capabilityVersionId:model===OLD_IMAGE?oldImageCapabilityId:catalog.capabilities.find(item=>item.model===model&&item.mode===MODE&&item.configurationCurrent).capabilityVersionId,
    mode:MODE,model,prompt:'Synthetic default image HTTP',parameters:{seconds:2},inputAssets:[{assetId,position:0,role:'reference'}]});
  const task=id=>runtime.request('/api/nova/tasks/'+id).then(response=>response.json()),post=input=>request('/api/nova/workbench/tasks',input),admitted=[];
  const withSize=await post({...make(MODEL),parameters:{seconds:2,size:'1280x720'}});assert.equal(withSize.status,400);assert.equal(calls.filter(call=>call.method==='POST').length,0);
  const rejectedInput={...make(MODEL),prompt:'reject once'},rejected=await post(rejectedInput);assert.equal(rejected.status,202);const rejectedId=(await rejected.json()).taskId;
  const failed=await until(async()=>{const value=await task(rejectedId);return value.status==='failed'?value:null;});assert.equal(failed.taskError.code,'REMOTE_REJECTED');
  assert.equal((await(await post(rejectedInput)).json()).taskId,rejectedId);
  for(const model of [MODEL,OLD,PREVIOUS,OLD_IMAGE]){
    const input=make(model),response=await post(input);assert.equal(response.status,202,JSON.stringify(await response.clone().json()));const taskId=(await response.json()).taskId;
    const dto=await until(async()=>{const value=await task(taskId);return value.upstreamTaskId?value:null;});
    assert.equal((await(await post(input)).json()).taskId,taskId);admitted.push({input,taskId,upstreamTaskId:dto.upstreamTaskId});
  }
  assert.equal(calls.filter(call=>call.method==='POST').length,5);
  const sent=calls.find(call=>call.method==='POST'&&call.body.model===MODEL);assert.equal(sent.type,'application/json');assert.deepEqual(Object.keys(sent.body),['model','prompt','duration','size','image']);assert.equal(sent.body.duration,2);assert.equal(sent.body.size,'1280x720');
  assert.deepEqual(Buffer.from(sent.body.image.split(',')[1],'base64'),original);
  assert.deepEqual(calls.find(call=>call.method==='POST'&&call.body.model===OLD).original,original);
  assert.ok(calls.find(call=>call.method==='POST'&&call.body.model===PREVIOUS).body.reference_images);
  const oldImage=calls.find(call=>call.method==='POST'&&call.body.model===OLD_IMAGE).body;assert.deepEqual(Object.keys(oldImage),['model','prompt','duration','image']);
  assert.deepEqual(Buffer.from(oldImage.image.split(',')[1],'base64'),original);
  assert.equal((await post({...admitted[0].input,prompt:'different intent'})).status,409);
  const db=new Database(path.join(directory,'tasks.sqlite'));let storedCapabilities;
  try{
    storedCapabilities=admitted.map(({input})=>db.prepare('SELECT * FROM model_capabilities WHERE id=?').get(input.capabilityVersionId));
    assert.equal(storedCapabilities.find(row=>row.model===OLD_IMAGE).evidence_version,'video-profiles-20261205-v3');
  }finally{db.close();}
  await runtime.crash();allowComplete=true;runtime=await start(directory,options);
  for(const {input,taskId,upstreamTaskId}of admitted){
    assert.equal((await(await post(input)).json()).taskId,taskId);
    const paused=await task(taskId);assert.equal(paused.upstreamTaskId,upstreamTaskId);assert.equal(paused.status,'polling_paused');
    assert.equal((await request('/api/nova/tasks/'+taskId+'/resume-polling',{})).status,200);
    const completed=await until(async()=>{const value=await task(taskId);return value.status==='completed'?value:null;});
    assert.equal(completed.outputAssets[0].validationState,'verified');assert.equal(completed.outputAssets[0].kind,'video');
    assert.ok(calls.some(call=>call.path==='/v1/videos/'+upstreamTaskId));assert.ok(calls.some(call=>call.path==='/v1/videos/'+upstreamTaskId+'/content'));
  }
  assert.equal((await(await post(rejectedInput)).json()).taskId,rejectedId);assert.equal((await task(rejectedId)).status,'failed');
  assert.equal(calls.filter(call=>call.method==='POST').length,5,'Errors, restart, duplicate IDs and resume never repeat or reformat a create request');
  const saved=new Database(path.join(directory,'tasks.sqlite'));
  try{
    for(const row of storedCapabilities)assert.deepEqual(saved.prepare('SELECT * FROM model_capabilities WHERE id=?').get(row.id),row);
    for(const {taskId,input}of admitted){
      const stored=saved.prepare('SELECT request_json,input_snapshot_json,task_error_json FROM tasks WHERE id=?').get(taskId),events=saved.prepare('SELECT payload_json FROM task_events WHERE task_id=?').all(taskId),dto=await task(taskId);
      assert.equal(JSON.parse(stored.input_snapshot_json).inputAssets[0].assetId,assetId);
      for(const value of [stored,events,dto]){assert.equal(JSON.stringify(value).includes('data:image/'),false);assert.equal(JSON.stringify(value).includes(original.toString('base64')),false);}
      assert.equal((await(await post(input)).json()).taskId,taskId);
    }
    assert.equal(runtime.output().includes('data:image/'),false);assert.equal(runtime.output().includes(original.toString('base64')),false);
  }finally{saved.close();}
});

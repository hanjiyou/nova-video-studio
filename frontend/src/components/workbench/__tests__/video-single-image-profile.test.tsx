import { useState } from 'react';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { DraftEditor } from '../DraftEditor';
import { generationPlan } from '@/lib/workbench-generation';
import { videoDefaults, videoRule, type VideoRule } from '@/lib/workbench-model-catalog';
import type { CapabilitySummary, ConnectionModels, ConnectionSummary } from '@/lib/connection-client';
import type { Draft } from '@/lib/workbench-client';
import type { AssetSummary } from '@/lib/workbench-task-client';
import rules from '../../../../../backend/connections/model-rules.json';

const model = 'fixture-video-image-a', otherModel = 'fixture-video-image-b';
const modes = ['video.text', 'video.single_reference', 'video.dual_reference', 'video.multi_reference'];
const connection: ConnectionSummary = { connectionId: 'connection', connectionVersionId: 'version', displayName: 'synthetic', provider: rules.provider, baseUrl: rules.baseUrl, protocol: 'openai', hasCredential: true, credentialState: 'ready', validationState: 'verified', lastCheckedAt: null, lastSuccessAt: null, modelsFetchedAt: null, errorCode: null, defaultImageModel: '', defaultVideoModel: model, isDefault: true };
const asset = (index = 0): AssetSummary => ({ assetId: 'original-' + index, kind: 'image', displayName: 'original-' + index + '.png', mimeType: 'image/png', byteLength: 23, sha256: 'synthetic-original', width: 811, height: 1337, availability: 'available', validationState: 'verified', previewUrl: '/synthetic-original-' + index + '.png' });
const draft: Draft = { mode: 'video.single_reference', model, prompt: '保留原图构图与剧情', parameters: {}, inputAssets: [asset()], revision: 1, updatedAt: null };

function catalog(): ConnectionModels {
  const videoRules = Object.fromEntries([model, otherModel].map(name => [name, videoRule(name, connection)!]));
  const capabilities: CapabilitySummary[] = Object.entries(videoRules).flatMap(([name, rule]) => modes.map(mode => ({ capabilityVersionId: name + mode, provider: connection.provider, baseUrl: connection.baseUrl, protocol: connection.protocol, model: name, mode, parameters: rule, evidenceVersion: rules.version, configurationCurrent: true, evidenceLevel: 'unverified', evidence: { sourceIds: [], applicationVerified: false, configuredProtocol: rule.profile } })));
  return { connectionVersionId: connection.connectionVersionId, modelsFetchedAt: '2026-12-05', models: [model, otherModel].map(model => ({ model, visibility: 'visible', categories: ['video'] })), capabilities, videoRules, videoRuleVersion: rules.version };
}

type EditorProps = { value?: Draft; models?: ConnectionModels; changed?: (patch: Partial<Draft>) => void };
function Editor({ value = draft, models = catalog(), changed = () => {} }: EditorProps) {
  const [current, setCurrent] = useState(value);
  return <DraftEditor draft={current} connection={connection} models={models} saving={false} onChange={patch => { changed(patch); setCurrent(previous => ({ ...previous, ...patch })); }} onConfigure={() => {}} onRetry={() => {}} onReload={() => {}} onSubmit={() => {}} />;
}
afterEach(cleanup);

it('generic inherited rules select the single-image protocol by mode for host catalogs and local defaults', () => {
  const models = catalog();
  for (const name of [model, otherModel]) {
    const raw = videoRule(name, connection, models)!;
    expect(raw.profile).toBe('openai-video-multipart-v1');
    expect(raw.sendSize).toBe(true);
    for (const source of [models, null]) {
      const single = videoRule(name, connection, source, 'video.single_reference')!;
      expect(single).toMatchObject({ profile: 'openai-video-json-image-string-size-v1', referenceSize: '1280x720', sendSize: false, sizeOptional: false, sizes: [], defaultSize: null });
      expect(videoDefaults(name, single, source)).toEqual({ seconds: 2 });
      expect(single.referenceLimits['video.single_reference']).toEqual({ min: 1, max: 1 });
    }
    for (const mode of ['video.text', 'video.dual_reference', 'video.multi_reference']) expect(videoRule(name, connection, models, mode)?.sendSize).toBe(true);
  }
  expect(videoRule(model, { ...connection, connectionVersionId: 'stale' }, models, draft.mode)).toBeNull();
});

it('single-image generation requests fixed dimensions while keeping actual geometry service-decided without size controls', () => {
  const models = { ...catalog(), modelSettings: { [model]: { defaultSeconds: 7 } } };
  const plan = generationPlan(draft, connection, models);
  expect(plan.blocked).toBe('');
  expect(plan.parameters).toEqual({ seconds: 7 });
  expect(draft.inputAssets).toEqual([asset()]);
  render(<Editor models={models} />);
  expect(screen.getByRole('spinbutton', { name: '视频时长（秒）' })).toHaveValue(7);
  expect(screen.getByText('请求尺寸 1280 × 720，实际尺寸和横竖方向由服务决定。')).toBeInTheDocument();
  expect(screen.queryByLabelText('视频画面尺寸')).not.toBeInTheDocument();
  expect(screen.queryByLabelText('宽度')).not.toBeInTheDocument();
  expect(screen.queryByText('导入参考图')).not.toBeInTheDocument();
  expect(screen.getByRole('button', { name: '生成视频' })).toBeEnabled();
  for (const assets of [[], [asset(), asset(1)]]) expect(generationPlan({ ...draft, inputAssets: assets }, connection, models).blocked).not.toBe('');
});

it('a retained image-string profile without fixed dimensions still reports that no dimensions are sent', () => {
  const models = catalog(), raw = models.videoRules![model];
  const single = { ...raw.modeProfiles!['video.single_reference'], profile: 'openai-video-json-image-string-v1' };
  delete single.referenceSize;
  const previous = { ...raw, modeProfiles: { ...raw.modeProfiles, 'video.single_reference': single } };
  models.videoRules = { ...models.videoRules, [model]: previous };
  models.capabilities = models.capabilities.map(capability => capability.model === model ? { ...capability, parameters: previous } : capability);
  expect(generationPlan(draft, connection, models).blocked).toBe('');
  render(<Editor models={models} />);
  expect(screen.getByText('尺寸由服务决定，不传尺寸参数。')).toBeInTheDocument();
  expect(screen.queryByText(/请求尺寸/)).not.toBeInTheDocument();
  expect(screen.queryByLabelText('视频画面尺寸')).not.toBeInTheDocument();
  expect(screen.getByRole('button', { name: '生成视频' })).toBeEnabled();
});

it('refresh and mode remount preserve old draft dimensions until the explicit remove action', () => {
  const models = catalog(), oldDraft = { ...draft, parameters: { seconds: 3, size: '1080x1920' } }, changed = vi.fn();
  const legacyRule = { ...models.videoRules![model] };
  delete legacyRule.modeProfiles;
  const legacyModels = { ...models, videoRules: { ...models.videoRules, [model]: legacyRule } };
  const view = render(<Editor value={oldDraft} models={legacyModels} changed={changed} />);
  expect(screen.getByLabelText('视频画面尺寸')).toHaveValue('1080x1920');
  view.rerender(<Editor value={oldDraft} models={models} changed={changed} />);
  view.rerender(<Editor key="single-mode-remount" value={oldDraft} models={models} changed={changed} />);
  expect(changed).not.toHaveBeenCalled();
  expect(oldDraft.parameters).toEqual({ seconds: 3, size: '1080x1920' });
  expect(generationPlan(oldDraft, connection, models).parameters).toEqual(oldDraft.parameters);
  expect(screen.queryByLabelText('视频画面尺寸')).not.toBeInTheDocument();
  expect(screen.getByRole('button', { name: '生成视频' })).toBeDisabled();
  fireEvent.click(screen.getByRole('button', { name: '移除旧尺寸参数' }));
  expect(changed).toHaveBeenCalledWith({ parameters: { seconds: 3 } });
  expect(screen.getByRole('button', { name: '生成视频' })).toBeEnabled();
  expect(screen.getByLabelText('剧情描述')).toHaveValue(oldDraft.prompt);
  expect(screen.getByAltText('参考图 1：original-0.png')).toBeInTheDocument();
  expect(oldDraft.parameters).toEqual({ seconds: 3, size: '1080x1920' });
});

it('model changes use the single-mode rule and retain old size for explicit removal', () => {
  const changed = vi.fn();
  render(<Editor value={{ ...draft, parameters: { seconds: 3, size: '720x1280' } }} changed={changed} />);
  fireEvent.change(screen.getByLabelText('生成模型'), { target: { value: otherModel } });
  expect(changed).toHaveBeenCalledWith({ model: otherModel, parameters: { seconds: 3, size: '720x1280' } });
  expect(screen.queryByLabelText('视频画面尺寸')).not.toBeInTheDocument();
  expect(screen.getByRole('button', { name: '生成视频' })).toBeDisabled();
  fireEvent.click(screen.getByRole('button', { name: '移除旧尺寸参数' }));
  expect(changed).toHaveBeenLastCalledWith({ parameters: { seconds: 3 } });
  expect(screen.getByRole('button', { name: '生成视频' })).toBeEnabled();
});

it('text and multiple-reference drafts keep their size parameters and inherited multipart protocol', () => {
  const models = catalog(), raw = JSON.stringify(models.videoRules);
  for (const [mode, count] of [['video.text', 0], ['video.dual_reference', 2], ['video.dual_reference', 3]] as const) {
    const value: Draft = { ...draft, mode, parameters: { seconds: 5, size: '720x1280' }, inputAssets: Array.from({ length: count }, (_, index) => asset(index)) };
    const plan = generationPlan(value, connection, models);
    expect(plan.blocked).toBe('');
    expect(plan.mode).toBe(count === 3 ? 'video.multi_reference' : mode);
    expect(plan.rule?.profile).toBe('openai-video-multipart-v1');
    expect(plan.parameters).toEqual(value.parameters);
  }
  expect(JSON.stringify(models.videoRules)).toBe(raw);
});

it('a malformed single-mode mapping never falls back to multipart submission', () => {
  const models = catalog(), invalid = { ...models.videoRules![model], modeProfiles: { 'video.single_reference': { ...models.videoRules![model].modeProfiles!['video.single_reference'], profile: 'unavailable-driver' } } } as VideoRule;
  const broken = { ...models, videoRules: { ...models.videoRules, [model]: invalid } };
  expect(videoRule(model, connection, broken, draft.mode)).toBeNull();
  expect(generationPlan(draft, connection, broken).blocked).not.toBe('');
});

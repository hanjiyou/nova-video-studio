import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useState } from 'react';
import { ConnectionForm } from '../ConnectionForm';
import { DraftEditor } from '../DraftEditor';
import { ModelDisplaySettings } from '../ModelDisplaySettings';
import { WorkbenchSettings } from '../WorkbenchSettings';
import { WorkbenchShell } from '../WorkbenchShell';
import { TaskDetails } from '../WorkbenchResults';
import { draftSourceMismatch, generationPlan, taskStage } from '@/lib/workbench-generation';
import { videoRule, videoPriceDetail, TOAPIS_H3_DRIVER, toapisRules } from '@/lib/workbench-model-catalog';
import { DRAFT_MODES, type Draft, type HistoryTask } from '@/lib/workbench-client';
import type { CapabilitySummary, ConnectionModels, ConnectionSummary, PurposeDefaults, ToapisAccountSnapshot } from '@/lib/connection-client';
import type { AssetSummary } from '@/lib/workbench-task-client';

const openConn: ConnectionSummary = {
  connectionId: '11111111-1111-4111-8111-111111111111',
  connectionVersionId: '11111111-1111-4111-8111-aaaaaaaaaaaa',
  displayName: 'OpenSosen 出图',
  baseUrl: 'https://newapi.opensosen.com/v1',
  provider: 'opensosen',
  protocol: 'openai',
  routeSupported: true,
  route: 'cn',
  routeRevision: 1,
  hasCredential: true,
  credentialState: 'ready',
  validationState: 'verified',
  lastCheckedAt: '2026-12-29T08:00:00Z',
  lastSuccessAt: '2026-12-29T08:00:00Z',
  modelsFetchedAt: '2026-12-29T08:00:00Z',
  errorCode: null,
  defaultImageModel: 'gpt-image-2.5-flare',
  defaultVideoModel: 'grok-imagine-video-1.5-6s',
  isDefault: true,
  isImageDefault: true,
  isVideoDefault: false,
  supportsImage: true,
  supportsVideo: true,
  activeTaskCount: 0,
  historicalTaskCount: 2,
};

const toapisConn: ConnectionSummary = {
  connectionId: '22222222-2222-4222-8222-222222222222',
  connectionVersionId: '22222222-2222-4222-8222-bbbbbbbbbbbb',
  displayName: 'ToAPIs 视频',
  baseUrl: 'https://api.toapis.cn/v1',
  provider: 'toapis',
  protocol: 'openai',
  routeSupported: false,
  route: null,
  routeRevision: null,
  hasCredential: true,
  credentialState: 'ready',
  validationState: 'verified',
  lastCheckedAt: '2026-12-29T08:00:00Z',
  lastSuccessAt: '2026-12-29T08:00:00Z',
  modelsFetchedAt: '2026-12-29T08:00:00Z',
  errorCode: null,
  defaultImageModel: '',
  defaultVideoModel: 'MiniMax-H3',
  isDefault: false,
  isImageDefault: false,
  isVideoDefault: true,
  supportsImage: false,
  supportsVideo: true,
  activeTaskCount: 1,
  historicalTaskCount: 3,
};

const openModels: ConnectionModels = {
  connectionVersionId: openConn.connectionVersionId,
  routeSupported: true,
  route: 'cn',
  routeRevision: 1,
  modelsFetchedAt: '2026-12-29T08:00:00Z',
  displaySettings: {
    revision: 1,
    imageModels: ['gpt-image-2.5-flare'],
    videoModels: ['grok-imagine-video-1.5-6s'],
    defaultImageModel: 'gpt-image-2.5-flare',
    defaultVideoModel: 'grok-imagine-video-1.5-6s',
    pricingGroup: null,
  },
  models: [
    { model: 'gpt-image-2.5-flare', visibility: 'visible', categories: ['image'], submissionEnabled: true, submissionEnabledByKind: { image: true, video: false } },
    { model: 'grok-imagine-video-1.5-6s', visibility: 'visible', categories: ['video'], submissionEnabled: true, submissionEnabledByKind: { image: false, video: true } },
  ],
  capabilities: [
    {
      capabilityVersionId: 'cap-flare-text',
      provider: 'opensosen',
      baseUrl: openConn.baseUrl,
      model: 'gpt-image-2.5-flare',
      mode: 'image.text',
      protocol: 'openai',
      parameters: {},
      evidenceLevel: 'application_verified',
      evidenceVersion: 'opensosen-application-evidence-2026-10-24-v1',
      evidence: { sourceIds: ['T15'], applicationVerified: true },
      isCurrent: true,
    },
  ],
};

function buildToapisModels(): ConnectionModels {
  const scope = { provider: 'toapis', baseUrl: 'https://api.toapis.cn/v1', protocol: 'openai' } as ConnectionSummary;
  const h3Ids = ['MiniMax-H3', 'MiniMax-H3-Lite', 'MiniMax-H3-Highspeed'];
  const vRules: Record<string, ReturnType<typeof videoRule> & object> = {};
  const capabilities: CapabilitySummary[] = [];
  for (const id of h3Ids) {
    const r = videoRule(id, scope)!;
    vRules[id] = r;
    for (const mode of r.modes) {
      capabilities.push({
        capabilityVersionId: `cap-${id}-${mode}`,
        provider: 'toapis',
        baseUrl: 'https://api.toapis.cn/v1',
        protocol: 'openai',
        model: id,
        mode,
        parameters: r as unknown as Record<string, unknown>,
        evidenceLevel: 'unverified',
        evidenceVersion: toapisRules.version,
        configurationCurrent: true,
        evidence: { sourceIds: [], applicationVerified: false, submissionPolicy: 'configured-video-profile-v1', configuredProtocol: TOAPIS_H3_DRIVER, submissionEnabled: true },
        isCurrent: true,
      });
    }
  }
  return {
    connectionVersionId: toapisConn.connectionVersionId,
    modelsFetchedAt: '2026-12-29T08:00:00Z',
    videoRuleVersion: toapisRules.version,
    videoRules: vRules,
    displaySettings: {
      revision: 1,
      imageModels: [],
      videoModels: h3Ids,
      defaultImageModel: null,
      defaultVideoModel: 'MiniMax-H3',
      pricingGroup: null,
    },
    models: [
      ...h3Ids.map(id => ({ model: id, visibility: 'visible' as const, categories: ['video'], submissionEnabled: true, submissionEnabledByKind: { image: false, video: true } })),
      { model: 'MiniMax-H3-Max-Turbo', visibility: 'visible' as const, categories: ['video'], submissionEnabled: false, submissionEnabledByKind: { image: false, video: false } },
    ],
    capabilities,
  };
}

const toapisModels = buildToapisModels();

const makeAsset = (i: number, width = 1280, height = 720): AssetSummary => ({
  assetId: `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`,
  kind: 'image',
  displayName: `frame-${i}.png`,
  mimeType: 'image/png',
  byteLength: 50000,
  sha256: String(i).padStart(64, 'a'),
  width,
  height,
  availability: 'available',
  validationState: 'verified',
  previewUrl: `/api/nova/assets/frame-${i}/content`,
});

const nineAssets = Array.from({ length: 9 }, (_, i) => makeAsset(i + 1));

beforeEach(() => {
  vi.spyOn(window, 'scrollTo').mockImplementation(() => {});
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  delete window.novaDesktop;
});

describe('ToAPIs H3 settings, pricing, edge cases and dual-provider workbench', () => {
  it('ConnectionForm supports ToAPIs China preset with /models?type=video and no CN/COM route selector', () => {
    render(<ConnectionForm connection={null} onSaved={vi.fn()} onModels={vi.fn()} />);
    fireEvent.change(screen.getByLabelText('服务预设'), { target: { value: 'toapis' } });
    expect(screen.getByLabelText('接口基础地址')).toHaveValue('https://api.toapis.cn/v1');
    expect(screen.getByText(/只读检查目标：优先 https:\/\/api\.toapis\.cn\/mcp.*https:\/\/api\.toapis\.cn\/v1\/models\?type=video \/ image/)).toBeInTheDocument();
    expect(screen.queryByLabelText('访问线路')).not.toBeInTheDocument();
  });

  it('WorkbenchSettings saves OpenSosen image + ToAPIs video atomically and warns before removing active connection', async () => {
    const savePurposeDefaults = vi.fn(async input => ({
      ok: true,
      purposeDefaults: {
        revision: input.expectedRevision + 1,
        explicit: true,
        image: { connectionId: input.imageConnectionId, connectionVersionId: openConn.connectionVersionId, model: input.imageModel },
        video: { connectionId: input.videoConnectionId, connectionVersionId: toapisConn.connectionVersionId, model: input.videoModel },
        updatedAt: '2026-12-29T09:00:00Z',
      },
      connections: [openConn, toapisConn],
    }));
    const removeConnection = vi.fn(async () => ({
      ok: true,
      removed: true,
      connectionId: toapisConn.connectionId,
      purposeDefaults: { revision: 2, explicit: true, image: { connectionId: openConn.connectionId, connectionVersionId: openConn.connectionVersionId, model: 'gpt-image-2.5-flare' }, video: { connectionId: null, connectionVersionId: null, model: null }, updatedAt: '2026-12-29T09:01:00Z' },
      connections: [openConn],
    }));
    window.novaDesktop = {
      savePurposeDefaults,
      removeConnection,
      getOutputDirectory: vi.fn(async () => ({ ok: true, directory: 'C:\\NovaOutputs', isDefault: true, exists: true, writable: true, versionId: 'v1' })),
    } as unknown as Window['novaDesktop'];

    const initialDefaults: PurposeDefaults = {
      revision: 0,
      explicit: false,
      image: { connectionId: openConn.connectionId, connectionVersionId: openConn.connectionVersionId, model: 'gpt-image-2.5-flare' },
      video: { connectionId: openConn.connectionId, connectionVersionId: openConn.connectionVersionId, model: 'grok-imagine-video-1.5-6s' },
      updatedAt: null,
    };
    const onDefaultsSaved = vi.fn();
    const onRemoved = vi.fn();

    render(
      <WorkbenchSettings
        connection={openConn}
        models={openModels}
        connections={[openConn, toapisConn]}
        purposeDefaults={initialDefaults}
        modelsByConnection={{ [openConn.connectionId]: openModels, [toapisConn.connectionId]: toapisModels }}
        onSaved={vi.fn()}
        onModels={vi.fn()}
        onPurposeDefaultsSaved={onDefaultsSaved}
        onConnectionRemoved={onRemoved}
        general={<div />}
        about={<div />}
      />
    );

    // Switch video default connection to ToAPIs and save atomically
    fireEvent.change(screen.getByLabelText('默认视频连接'), { target: { value: toapisConn.connectionId } });
    expect(screen.getByLabelText('默认视频型号')).toHaveValue('MiniMax-H3');
    fireEvent.click(screen.getByRole('button', { name: '保存默认设置' }));
    await waitFor(() => expect(savePurposeDefaults).toHaveBeenCalledTimes(1));
    expect(savePurposeDefaults).toHaveBeenCalledWith(expect.objectContaining({
      expectedRevision: 0,
      imageConnectionId: openConn.connectionId,
      imageModel: 'gpt-image-2.5-flare',
      videoConnectionId: toapisConn.connectionId,
      videoModel: 'MiniMax-H3',
    }));
    expect(onDefaultsSaved).toHaveBeenCalledTimes(1);

    // Removing ToAPIs warns about active task count & default impact before invoking IPC
    fireEvent.click(screen.getByRole('button', { name: '移除连接 ToAPIs 视频' }));
    expect(removeConnection).not.toHaveBeenCalled();
    expect(screen.getByRole('alertdialog', { name: '移除连接确认' })).toHaveTextContent('1 个进行中的任务');
    fireEvent.click(screen.getByRole('button', { name: '确认移除连接' }));
    await waitFor(() => expect(removeConnection).toHaveBeenCalledWith(expect.objectContaining({
      connectionId: toapisConn.connectionId,
      allowActiveTasks: true,
    })));
    expect(onRemoved).toHaveBeenCalledTimes(1);
  });

  it('Example 2 pricing and H3 DraftEditor edge cases: 2K -> Lite preservation, adaptive -> Lite, 8/9 refs, landscape first-frame, first/last swap, and draft source mismatch', () => {
    // Example 2 exact CNY calculations
    const stdRule = videoRule('MiniMax-H3', toapisConn, toapisModels)!;
    const liteRule = videoRule('MiniMax-H3-Lite', toapisConn, toapisModels)!;
    expect(videoPriceDetail(stdRule, { seconds: 10, resolution: '768P' }, 2)?.display).toBe('2.50');
    expect(videoPriceDetail(stdRule, { seconds: 10, resolution: '768P' }, 7)?.display).toBe('2.70');
    expect(videoPriceDetail(liteRule, { seconds: 10, resolution: '768P' }, 7)?.display).toBe('1.43');

    // Interactive DraftEditor: 2K on Standard -> switch to Lite preserves 2K and blocks with explicit adjustment guidance
    function Harness({ initial }: { initial: Draft }) {
      const [draft, setDraft] = useState<Draft>(initial);
      return (
        <DraftEditor
          draft={draft}
          connection={toapisConn}
          models={toapisModels}
          saving={false}
          onChange={patch => setDraft(prev => ({ ...prev, ...patch }))}
          onConfigure={vi.fn()}
          onRetry={vi.fn()}
          onReload={vi.fn()}
          onSubmit={vi.fn()}
        />
      );
    }

    const view = render(
      <Harness
        initial={{
          mode: 'video.multi_reference',
          model: 'MiniMax-H3',
          prompt: '七图参考测试',
          parameters: { seconds: 10, resolution: '2K', aspectRatio: 'adaptive' },
          inputAssets: nineAssets.slice(0, 7),
          revision: 1,
          updatedAt: null,
        }}
      />
    );
    expect(screen.getByRole('button', { name: '生成视频' })).toBeEnabled();
    expect(screen.getByText('¥4.20')).toBeInTheDocument(); // 10*0.40 + 2*0.10 = 4.20

    // Switch Standard -> Lite: BOTH 2K and adaptive are preserved (not silently overwritten) and blocked
    fireEvent.change(screen.getByLabelText('生成模型'), { target: { value: 'MiniMax-H3-Lite' } });
    expect(screen.getByLabelText('输出分辨率')).toHaveValue('2K');
    expect(screen.getByLabelText('画幅比例')).toHaveValue('adaptive');
    expect(screen.getByRole('button', { name: '生成视频' })).toBeDisabled();
    expect(screen.getByText(/当前型号不支持 2K 分辨率/)).toBeInTheDocument();

    // User explicitly adjusts resolution to 768P and aspectRatio to 16:9 -> enabled with exact ¥1.43 price!
    fireEvent.click(screen.getByRole('button', { name: '调整为 768P' }));
    fireEvent.click(screen.getByRole('button', { name: '调整为 21:9' }));
    expect(screen.getByText('¥1.43')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '生成视频' })).toBeEnabled();
    view.unmount();

    // 8th/9th image allowed on H3 multi_reference
    const plan9 = generationPlan({
      mode: 'video.multi_reference',
      model: 'MiniMax-H3',
      prompt: '九图参考',
      parameters: { seconds: 5, resolution: '768P', aspectRatio: 'adaptive' },
      inputAssets: nineAssets,
      revision: 1,
      updatedAt: null,
    }, toapisConn, toapisModels);
    expect(plan9.blocked).toBe('');

    // Single first-frame landscape image hides aspect ratio and shows follow-input hint
    const singleView = render(
      <Harness
        initial={{
          mode: 'video.single_reference',
          model: 'MiniMax-H3',
          prompt: '横图首帧',
          parameters: { seconds: 5, resolution: '768P' },
          inputAssets: [makeAsset(1, 1280, 720)],
          revision: 1,
          updatedAt: null,
        }}
      />
    );
    expect(screen.queryByLabelText('画幅比例')).not.toBeInTheDocument();
    expect(screen.getByText(/画幅跟随输入图片/)).toBeInTheDocument();
    expect(screen.getByText(/第三方上传告知/)).toBeInTheDocument();
    singleView.unmount();

    // First/last frame 2 slots + explicit swap
    const changed = vi.fn();
    const flfView = render(
      <DraftEditor
        draft={{
          mode: 'video.first_last_frame',
          model: 'MiniMax-H3',
          prompt: '首尾帧测试',
          parameters: { seconds: 5, resolution: '768P' },
          inputAssets: [nineAssets[0], nineAssets[1]],
          revision: 1,
          updatedAt: null,
        }}
        connection={toapisConn}
        models={toapisModels}
        saving={false}
        onChange={changed}
        onConfigure={vi.fn()}
        onRetry={vi.fn()}
        onReload={vi.fn()}
        onSubmit={vi.fn()}
      />
    );
    expect(screen.getByText('首帧')).toBeInTheDocument();
    expect(screen.getByText('尾帧')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '互换首尾帧' }));
    expect(changed).toHaveBeenCalledWith({ inputAssets: [nineAssets[1], nineAssets[0]] });
    flfView.unmount();

    // Draft source mismatch blocks silent sending of old OpenSosen assets to ToAPIs until explicit migration
    const mismatchPlan = generationPlan({
      mode: 'video.single_reference',
      model: 'MiniMax-H3',
      sourceConnectionId: openConn.connectionId,
      prompt: '旧草稿',
      parameters: { seconds: 5, resolution: '768P' },
      inputAssets: [nineAssets[0]],
      revision: 2,
      updatedAt: '2026-12-29T00:00:00Z',
    }, toapisConn, toapisModels);
    expect(mismatchPlan.issues.some(i => i.code === 'provider-mismatch')).toBe(true);
    expect(mismatchPlan.blocked).toMatch(/不会将原输入或素材静默发送/);
  });

  it('Example 1 WorkbenchShell: OpenSosen image + ToAPIs video active simultaneously without provider selector on generation pages', async () => {
    const defaults: PurposeDefaults = {
      revision: 1,
      explicit: true,
      image: { connectionId: openConn.connectionId, connectionVersionId: openConn.connectionVersionId, model: 'gpt-image-2.5-flare' },
      video: { connectionId: toapisConn.connectionId, connectionVersionId: toapisConn.connectionVersionId, model: 'MiniMax-H3' },
      updatedAt: '2026-12-29T08:00:00Z',
    };
    const draftStore = new Map<string, Draft>([
      ...DRAFT_MODES,
      'video.first_last_frame',
      'video.multi_reference',
    ].map(m => [m, { mode: m as Draft['mode'], prompt: '', model: '', parameters: {}, inputAssets: [], revision: 0, updatedAt: null }]));

    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (url === '/api/nova/connections/current') return Response.json({ connection: openConn, connections: [openConn, toapisConn], purposeDefaults: defaults });
      if (url.includes(openConn.connectionId + '/models')) return Response.json(openModels);
      if (url.includes(toapisConn.connectionId + '/models')) return Response.json(toapisModels);
      if (url.includes('/check')) return Response.json({ stale: false, cached: true });
      if (url.includes('/pricing')) return Response.json({ connectionVersionId: openConn.connectionVersionId, route: 'cn', routeRevision: 1, model: 'gpt-image-2.5-flare', group: null, stale: false, cached: false, reason: 'PRICING_GROUP_REQUIRED', estimate: null });
      if (url.startsWith('/api/nova/storage/settings/')) return Response.json({ setting: { key: url.split('/').pop(), value: url.endsWith('/onboarding') ? { dismissed: true, step: 'completed' } : null, revision: 0, updatedAt: null } });
      if (url.startsWith('/api/nova/storage/drafts/')) return Response.json({ draft: draftStore.get(url.split('/').pop()!) });
      if (url === '/api/nova/storage/groups') return Response.json({ items: [{ groupId: '00000000-0000-4000-8000-000000000002', name: '未分组', isDefault: true, createdAt: '', outputLocation: '' }], defaultGroupId: '00000000-0000-4000-8000-000000000002' });
      if (url.startsWith('/api/nova/storage/tasks') || url === '/api/nova/storage/submissions') return Response.json({ items: [], total: 0 });
      return Response.json({});
    }));

    render(<WorkbenchShell />);
    await screen.findByRole('heading', { name: '图片生成' });
    expect(screen.getByText(/当前图片服务/)).toHaveTextContent('OpenSosen 出图');
    expect(screen.queryByLabelText('默认图片连接')).not.toBeInTheDocument();

    // Switch to Video page: automatically uses ToAPIs with all 4 H3 mode tabs
    fireEvent.click(screen.getByRole('button', { name: '视频生成' }));
    await screen.findByRole('heading', { name: '视频生成' });
    expect(screen.getByText(/当前视频服务/)).toHaveTextContent('ToAPIs 视频');
    expect(screen.getByRole('tab', { name: '文生视频' })).toBeInTheDocument();
    expect(screen.getByRole('tab', { name: '单首帧' })).toBeInTheDocument();
    expect(screen.getByRole('tab', { name: '首尾帧' })).toBeInTheDocument();
    expect(screen.getByRole('tab', { name: '图片参考' })).toBeInTheDocument();
  });

  it('TaskDetails displays billing status/amounts and exposes reconcile-business-id for submission_unknown ToAPIs tasks', async () => {
    const task: HistoryTask = {
      id: '33333333-3333-4333-8333-333333333333',
      localTaskId: '33333333-3333-4333-8333-333333333333',
      status: 'submission_unknown',
      mode: 'video.text',
      mediaKind: 'video',
      model: 'MiniMax-H3',
      prompt: '核对业务 ID',
      parameters: { seconds: 5, resolution: '768P', aspectRatio: '16:9' },
      clientBusinessId: 'nova-33333333-3333-4333-8333-333333333333',
      upstreamTaskId: null,
      dispatchStartedAt: '2026-12-29T08:00:00Z',
      billing: { status: 'settled', credits: '100', costUsd: '0.5' },
      createdAt: '2026-12-29T08:00:00Z',
      completedAt: null,
      expiresAt: null,
      inputAssets: [],
      outputAssets: [],
    };
    const fetcher = vi.fn(async (url: string, init?: RequestInit) => {
      if (url.endsWith('/reconcile-business-id') && init?.method === 'POST') {
        return Response.json({ task: { ...task, status: 'polling_paused', upstreamTaskId: 'vid_h3_reconciled' } });
      }
      return Response.json({ task });
    });
    vi.stubGlobal('fetch', fetcher);

    render(<TaskDetails task={task} now={Date.now()} onClose={vi.fn()} onReuse={vi.fn()} onVideo={vi.fn()} onChanged={vi.fn()} />);
    expect(screen.getByText('nova-33333333-3333-4333-8333-333333333333')).toBeInTheDocument();
    expect(screen.getByText(/已结算（settled）/)).toHaveTextContent('100 Credits · $0.5 USD');
    fireEvent.click(screen.getByRole('button', { name: '按原业务 ID 查询核对' }));
    await waitFor(() => expect(fetcher).toHaveBeenCalledWith(expect.stringContaining('/reconcile-business-id'), expect.objectContaining({ method: 'POST' })));
  });

  it('ConnectionForm clears typed API Key when switching provider preset or changing custom origin', () => {
    render(<ConnectionForm connection={null} onSaved={vi.fn()} onModels={vi.fn()} />);
    const keyInput = screen.getByPlaceholderText('填写你的 API Key') as HTMLInputElement;
    fireEvent.change(keyInput, { target: { value: 'typed-opensosen-secret' } });
    expect(keyInput.value).toBe('typed-opensosen-secret');

    // Switching preset from opensosen -> toapis clears unsaved typed key
    fireEvent.change(screen.getByLabelText('服务预设'), { target: { value: 'toapis' } });
    expect(keyInput.value).toBe('');

    // Switching to custom and changing origin also clears unsaved typed key
    fireEvent.change(screen.getByLabelText('服务预设'), { target: { value: 'openai-compatible' } });
    fireEvent.change(screen.getByLabelText('接口基础地址'), { target: { value: 'https://first.example/v1' } });
    fireEvent.change(keyInput, { target: { value: 'typed-first-origin-secret' } });
    expect(keyInput.value).toBe('typed-first-origin-secret');
    fireEvent.change(screen.getByLabelText('接口基础地址'), { target: { value: 'https://second.example/v1' } });
    expect(keyInput.value).toBe('');
  });

  it('draftSourceMismatch blocks persisted v14 null-source draft with content while allowing new blank draft, and taskStage prioritizes submission_unknown over parsing phase', () => {
    const v14Migrated: Draft = {
      mode: 'video.single_reference',
      prompt: 'v14 旧草稿',
      model: 'MiniMax-H3',
      parameters: { seconds: 5, resolution: '768P' },
      sourceConnectionId: null,
      inputAssets: [{ assetId: '55555555-5555-4555-8555-555555555555', kind: 'image', mimeType: 'image/png', byteLength: 1024, sha256: 'abc', displayName: 'v14.png', availability: 'available', previewUrl: '/api/nova/assets/55555555-5555-4555-8555-555555555555/content', validationState: 'verified' }],
      revision: 1,
      updatedAt: '2026-12-28T00:00:00Z',
    };
    const blankNew: Draft = {
      mode: 'video.text',
      prompt: '',
      model: '',
      parameters: {},
      sourceConnectionId: null,
      inputAssets: [],
      revision: 0,
      updatedAt: null,
    };
    expect(draftSourceMismatch(v14Migrated, toapisConn)).toBe(true);
    expect(draftSourceMismatch(blankNew, toapisConn)).toBe(false);
    const blockedPlan = generationPlan(v14Migrated, toapisConn, toapisModels, 'MiniMax-H3');
    expect(blockedPlan.blocked).toBeTruthy();
    expect(blockedPlan.issues.some(i => i.code === 'provider-mismatch')).toBe(true);

    // submission_unknown must display billing/manual-reconcile guidance even when phase is still 'parsing'
    const unknownTask = {
      id: '44444444-4444-4444-8444-444444444444',
      localTaskId: '44444444-4444-4444-8444-444444444444',
      status: 'submission_unknown',
      phase: 'parsing',
      mode: 'video.text',
      mediaKind: 'video',
      model: 'MiniMax-H3',
      prompt: 'lost ack',
      parameters: {},
      localExecutionActive: true,
      createdAt: '2026-12-29T08:00:00Z',
      completedAt: null,
      expiresAt: null,
      inputAssets: [],
      outputAssets: [],
    } as HistoryTask;
    expect(taskStage(unknownTask)).toBe('提交结果待核对（可能已计费，请手动核对）');
  });

  it('PurposeDefaultSettings preselects single verified ToAPIs Lite-only async catalog with empty display, enables hidden model on save, and respects explicit clear/cancel/manual selection', async () => {
    const liteOnlyCatalog: ConnectionModels = {
      ...toapisModels,
      displaySettings: {
        revision: 1,
        imageModels: [],
        videoModels: [],
        defaultImageModel: null,
        defaultVideoModel: null,
        pricingGroup: null,
      },
      models: [
        { model: 'MiniMax-H3-Lite', visibility: 'visible', categories: ['video'], submissionEnabled: true, submissionEnabledByKind: { image: false, video: true } },
        { model: 'MiniMax-H3', visibility: 'absent', categories: ['video'], submissionEnabled: true, submissionEnabledByKind: { image: false, video: true } },
        { model: 'MiniMax-H3-Highspeed', visibility: 'absent', categories: ['video'], submissionEnabled: true, submissionEnabledByKind: { image: false, video: true } },
      ],
    };

    let resolveFetch!: (res: Response) => void;
    const fetchPromise = new Promise<Response>(r => { resolveFetch = r; });
    vi.stubGlobal('fetch', vi.fn(() => fetchPromise));

    const saveDefaultsMock = vi.fn(async input => ({
      ok: true,
      purposeDefaults: {
        revision: 1,
        explicit: true,
        image: { connectionId: null, connectionVersionId: null, model: null },
        video: { connectionId: input.videoConnectionId, connectionVersionId: toapisConn.connectionVersionId, model: input.videoModel },
        updatedAt: '2026-12-30T00:00:00Z',
      },
      connections: [toapisConn],
    }));
    window.novaDesktop = {
      savePurposeDefaults: saveDefaultsMock,
      getOutputDirectory: vi.fn(async () => ({ ok: true, displayName: '合成输出目录' })),
    } as never;

    const initialDefaults: PurposeDefaults = {
      revision: 0,
      explicit: false,
      image: { connectionId: null, connectionVersionId: null, model: null },
      video: { connectionId: null, connectionVersionId: null, model: null },
      updatedAt: null,
    };

    function SettingsHarness({ defaultsInit }: { defaultsInit: PurposeDefaults }) {
      const [defs, setDefs] = useState(defaultsInit);
      const [mMap, setMMap] = useState<Record<string, ConnectionModels | null>>({});
      return (
        <WorkbenchSettings
          connection={toapisConn}
          models={mMap[toapisConn.connectionId] ?? null}
          connections={[toapisConn]}
          purposeDefaults={defs}
          modelsByConnection={mMap}
          onSaved={vi.fn()}
          onModels={(loaded, cid) => setMMap(prev => ({ ...prev, [cid || toapisConn.connectionId]: loaded }))}
          onPurposeDefaultsSaved={next => setDefs(next)}
          onConnectionRemoved={vi.fn()}
          general={<div />}
          about={<div />}
        />
      );
    }

    const view = render(<SettingsHarness defaultsInit={initialDefaults} />);

    // 1. Before async catalog arrives: ToAPIs preselected for Video ONLY (Image stays empty), Save disabled while loading
    expect(screen.getByLabelText('默认图片连接')).toHaveValue('');
    expect(screen.getByLabelText('默认视频连接')).toHaveValue(toapisConn.connectionId);
    expect(screen.getByRole('button', { name: '保存默认设置' })).toBeDisabled();

    // 2. Async catalog arrives late with ONLY MiniMax-H3-Lite visible and displaySettings.videoModels=[]
    resolveFetch(Response.json(liteOnlyCatalog));
    await waitFor(() => expect(screen.getByLabelText('默认视频型号')).toHaveValue('MiniMax-H3-Lite'));
    expect(screen.getByText(/保存后同步显示/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '保存默认设置' })).toBeEnabled();

    // 3. ToAPIs Model Management shows ONLY Video card, NO empty Image card, NO second 刷新列表 / 设为默认 button!
    expect(screen.queryByRole('region', { name: '图片模型' })).not.toBeInTheDocument();
    expect(screen.getByRole('region', { name: '视频模型' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '刷新列表' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /设为默认/ })).not.toBeInTheDocument();
    expect(screen.queryByLabelText('图片参考价分组')).not.toBeInTheDocument();

    // 4. Cancel button restores saved empty baseline and does NOT bounce back to preselected!
    fireEvent.click(screen.getByRole('button', { name: '取消修改' }));
    expect(screen.getByLabelText('默认视频连接')).toHaveValue('');
    expect(screen.getByLabelText('默认视频型号')).toHaveValue('');

    // 5. Manually choosing ToAPIs immediately preselects MiniMax-H3-Lite and one-click save passes enableHiddenVideoModel + expectedVideoDisplayRevision!
    fireEvent.change(screen.getByLabelText('默认视频连接'), { target: { value: toapisConn.connectionId } });
    expect(screen.getByLabelText('默认视频型号')).toHaveValue('MiniMax-H3-Lite');
    fireEvent.click(screen.getByRole('button', { name: '保存默认设置' }));
    await waitFor(() => expect(saveDefaultsMock).toHaveBeenCalledTimes(1));
    expect(saveDefaultsMock).toHaveBeenCalledWith({
      expectedRevision: 0,
      imageConnectionId: null,
      imageModel: null,
      videoConnectionId: toapisConn.connectionId,
      videoModel: 'MiniMax-H3-Lite',
      expectedVideoVersionId: toapisConn.connectionVersionId,
      expectedVideoDisplayRevision: 1,
      enableHiddenVideoModel: true,
    });
    view.unmount();

    // 6. Explicit empty saved defaults (explicit: true, video: null) MUST NOT auto-select ToAPIs
    const explicitEmpty: PurposeDefaults = {
      revision: 2,
      explicit: true,
      image: { connectionId: null, connectionVersionId: null, model: null },
      video: { connectionId: null, connectionVersionId: null, model: null },
      updatedAt: '2026-12-30T00:00:00Z',
    };
    render(
      <WorkbenchSettings
        connection={toapisConn}
        models={liteOnlyCatalog}
        connections={[toapisConn]}
        purposeDefaults={explicitEmpty}
        modelsByConnection={{ [toapisConn.connectionId]: liteOnlyCatalog }}
        onSaved={vi.fn()}
        onModels={vi.fn()}
        onPurposeDefaultsSaved={vi.fn()}
        onConnectionRemoved={vi.fn()}
        general={<div />}
        about={<div />}
      />,
    );
    expect(screen.getByLabelText('默认视频连接')).toHaveValue('');
    expect(screen.getByLabelText('默认图片连接')).toHaveValue('');
  });

  it('ModelDisplaySettings in multi-provider displayOnly mode protects active default model from hiding and allows show/hide save without second default', async () => {
    const activeDefaults: PurposeDefaults = {
      revision: 1,
      explicit: true,
      image: { connectionId: null, connectionVersionId: null, model: null },
      video: { connectionId: toapisConn.connectionId, connectionVersionId: toapisConn.connectionVersionId, model: 'MiniMax-H3-Lite' },
      updatedAt: '2026-12-30T00:00:00Z',
    };
    const cat: ConnectionModels = {
      ...toapisModels,
      displaySettings: {
        revision: 2,
        imageModels: [],
        videoModels: ['MiniMax-H3-Lite', 'MiniMax-H3'],
        defaultImageModel: null,
        defaultVideoModel: 'MiniMax-H3-Lite',
        pricingGroup: null,
      },
    };
    const fetcher = vi.fn(async (_url: unknown, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body));
      expect(body.displayOnly).toBe(true);
      expect(body.videoModels).toEqual(['MiniMax-H3-Lite']);
      return Response.json({ ...cat, displaySettings: { ...cat.displaySettings!, revision: 3, videoModels: body.videoModels } });
    });
    vi.stubGlobal('fetch', fetcher);

    render(
      <WorkbenchSettings
        connection={toapisConn}
        models={cat}
        connections={[toapisConn]}
        purposeDefaults={activeDefaults}
        modelsByConnection={{ [toapisConn.connectionId]: cat }}
        onSaved={vi.fn()}
        onModels={vi.fn()}
        onPurposeDefaultsSaved={vi.fn()}
        onConnectionRemoved={vi.fn()}
        general={<div />}
        about={<div />}
      />,
    );

    const liteCheck = screen.getByRole('checkbox', { name: '在生成页显示 MiniMax-H3-Lite' });
    const h3Check = screen.getByRole('checkbox', { name: '在生成页显示 MiniMax-H3' });
    expect(liteCheck).toBeChecked();
    expect(liteCheck).toBeDisabled();
    expect(screen.getByText('默认使用中')).toBeInTheDocument();

    // Unchecking non-default MiniMax-H3 saves cleanly in displayOnly mode
    expect(h3Check).toBeEnabled();
    fireEvent.click(h3Check);
    fireEvent.click(screen.getByRole('button', { name: '保存显示设置' }));
    await waitFor(() => expect(fetcher).toHaveBeenCalledTimes(1));
  });

  it('PurposeDefaultSettings handles unverified connection, 0 usable models, and catalog load error + retry', async () => {
    const unverifiedToapis: ConnectionSummary = {
      ...toapisConn,
      connectionId: 'conn_toapis_unverified',
      displayName: 'ToAPIs 未验证',
      validationState: 'unverified',
      lastCheckedAt: null,
      lastSuccessAt: null,
    };
    const emptyModelsCatalog: ConnectionModels = {
      ...toapisModels,
      models: [
        { model: 'MiniMax-H3-Max-Turbo', visibility: 'visible', categories: ['video'], submissionEnabled: false, submissionEnabledByKind: { image: false, video: false } },
      ],
    };

    let modelsFetchCount = 0;
    const fetcher = vi.fn(async (input: unknown) => {
      const url = String(input);
      if (url.includes(toapisConn.connectionId) && url.endsWith('/models')) {
        modelsFetchCount++;
        if (modelsFetchCount === 1) {
          return new Response(JSON.stringify({ code: 'UPSTREAM_ERROR', message: '目录暂时不可用' }), { status: 502 });
        }
        return Response.json(emptyModelsCatalog);
      }
      return Response.json(emptyModelsCatalog);
    });
    vi.stubGlobal('fetch', fetcher);

    window.novaDesktop = {
      savePurposeDefaults: vi.fn(),
      getOutputDirectory: vi.fn(async () => ({ ok: true, displayName: '合成输出目录' })),
    } as never;

    const initialDefaults: PurposeDefaults = {
      revision: 1,
      explicit: true,
      image: { connectionId: null, connectionVersionId: null, model: null },
      video: { connectionId: null, connectionVersionId: null, model: null },
      updatedAt: '2026-12-30T00:00:00Z',
    };

    function ExceptionHarness() {
      const [defs, setDefs] = useState(initialDefaults);
      const [mMap, setMMap] = useState<Record<string, ConnectionModels | null>>({});
      return (
        <WorkbenchSettings
          connection={unverifiedToapis}
          models={mMap[unverifiedToapis.connectionId] ?? null}
          connections={[toapisConn, unverifiedToapis]}
          purposeDefaults={defs}
          modelsByConnection={mMap}
          onSaved={vi.fn()}
          onModels={(loaded, cid) => setMMap(prev => ({ ...prev, [cid || unverifiedToapis.connectionId]: loaded }))}
          onPurposeDefaultsSaved={next => setDefs(next)}
          onConnectionRemoved={vi.fn()}
          general={<div />}
          about={<div />}
        />
      );
    }

    render(<ExceptionHarness />);

    // 1. Unverified connection shows warning and disables Save
    fireEvent.change(screen.getByLabelText('默认视频连接'), { target: { value: unverifiedToapis.connectionId } });
    expect(screen.getByText(/所选连接尚未验证/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '保存默认设置' })).toBeDisabled();

    // 2. Verified connection whose first catalog fetch fails shows error + retry button
    fireEvent.change(screen.getByLabelText('默认视频连接'), { target: { value: toapisConn.connectionId } });
    await waitFor(() => expect(screen.getByText(/模型目录读取失败/)).toBeInTheDocument());
    expect(screen.getByRole('button', { name: '保存默认设置' })).toBeDisabled();

    // 3. Click 重试加载 -> returns 0 submission-enabled models -> shows warning and disables Save
    fireEvent.click(screen.getByRole('button', { name: '重试加载' }));
    await waitFor(() => expect(screen.getByText(/暂无已接入且可用的视频型号/)).toBeInTheDocument());
    expect(screen.getByRole('button', { name: '保存默认设置' })).toBeDisabled();
    expect(modelsFetchCount).toBe(2);
  });

  it('PurposeDefaultSettings preserves manual selection across catalog refresh and recovers from MODEL_DISPLAY_CONFLICT', async () => {
    const saveDefaultsMock = vi.fn(async () => ({
      ok: false,
      code: 'MODEL_DISPLAY_CONFLICT',
      message: '模型显示配置已更新，请重新读取。',
    }));
    vi.stubGlobal('fetch', vi.fn(async (input: unknown) => {
      const url = String(input);
      if (url.endsWith('/api/nova/connections/current')) {
        return Response.json({
          connection: toapisConn,
          connections: [toapisConn],
          purposeDefaults: {
            revision: 4,
            explicit: true,
            image: { connectionId: null, connectionVersionId: null, model: null },
            video: { connectionId: toapisConn.connectionId, connectionVersionId: toapisConn.connectionVersionId, model: 'MiniMax-H3-Highspeed' },
            updatedAt: '2026-12-30T00:00:00Z',
          },
        });
      }
      return Response.json(toapisModels);
    }));
    window.novaDesktop = {
      savePurposeDefaults: saveDefaultsMock,
      getOutputDirectory: vi.fn(async () => ({ ok: true, displayName: '合成输出目录' })),
    } as never;

    const initialDefaults: PurposeDefaults = {
      revision: 1,
      explicit: true,
      image: { connectionId: null, connectionVersionId: null, model: null },
      video: { connectionId: toapisConn.connectionId, connectionVersionId: toapisConn.connectionVersionId, model: 'MiniMax-H3' },
      updatedAt: '2026-12-30T00:00:00Z',
    };

    function ConflictHarness() {
      const [defs, setDefs] = useState(initialDefaults);
      const [mMap, setMMap] = useState<Record<string, ConnectionModels | null>>({ [toapisConn.connectionId]: toapisModels });
      return (
        <div>
          <button
            type="button"
            onClick={() => setMMap({
              [toapisConn.connectionId]: {
                ...toapisModels,
                displaySettings: { ...toapisModels.displaySettings!, revision: 9 },
              },
            })}
          >
            模拟目录更新
          </button>
          <WorkbenchSettings
            connection={toapisConn}
            models={mMap[toapisConn.connectionId] ?? null}
            connections={[toapisConn]}
            purposeDefaults={defs}
            modelsByConnection={mMap}
            onSaved={vi.fn()}
            onModels={(loaded, cid) => setMMap(prev => ({ ...prev, [cid || toapisConn.connectionId]: loaded }))}
            onPurposeDefaultsSaved={next => setDefs(next)}
            onConnectionRemoved={vi.fn()}
            general={<div />}
            about={<div />}
          />
        </div>
      );
    }

    render(<ConflictHarness />);

    // User manually selects MiniMax-H3-Lite
    fireEvent.change(screen.getByLabelText('默认视频型号'), { target: { value: 'MiniMax-H3-Lite' } });
    expect(screen.getByLabelText('默认视频型号')).toHaveValue('MiniMax-H3-Lite');

    // Catalog refreshes asynchronously -> manual selection MUST NOT be overwritten
    fireEvent.click(screen.getByRole('button', { name: '模拟目录更新' }));
    expect(screen.getByLabelText('默认视频型号')).toHaveValue('MiniMax-H3-Lite');

    // Saving hits MODEL_DISPLAY_CONFLICT -> shows conflict alert and 重新读取默认设置 button
    fireEvent.click(screen.getByRole('button', { name: '保存默认设置' }));
    await waitFor(() => expect(screen.getByRole('button', { name: '重新读取默认设置' })).toBeInTheDocument());

    // Clicking 重新读取默认设置 reloads latest server state (MiniMax-H3-Highspeed)
    fireEvent.click(screen.getByRole('button', { name: '重新读取默认设置' }));
    await waitFor(() => expect(screen.getByLabelText('默认视频型号')).toHaveValue('MiniMax-H3-Highspeed'));
  });

  it('P1-1: delisted explicit default is preserved (never auto-replaced by remaining single candidate) in both directions and blocks cross-purpose save', async () => {
    const h3OnlyCatalog: ConnectionModels = {
      ...toapisModels,
      displaySettings: {
        revision: 2,
        imageModels: [],
        videoModels: ['MiniMax-H3-Lite'],
        defaultImageModel: null,
        defaultVideoModel: 'MiniMax-H3-Lite',
        pricingGroup: null,
      },
      models: [
        { model: 'MiniMax-H3', visibility: 'visible', categories: ['video'], submissionEnabled: true, submissionEnabledByKind: { image: false, video: true } },
        { model: 'MiniMax-H3-Lite', visibility: 'absent', categories: ['video'], submissionEnabled: true, submissionEnabledByKind: { image: false, video: true } },
      ],
    };
    const saveDefaultsMock = vi.fn();
    window.novaDesktop = {
      savePurposeDefaults: saveDefaultsMock,
      getOutputDirectory: vi.fn(async () => ({ ok: true, displayName: '合成输出目录' })),
    } as never;
    vi.stubGlobal('fetch', vi.fn(async () => Response.json(h3OnlyCatalog)));

    const explicitLiteDefaults: PurposeDefaults = {
      revision: 1,
      explicit: true,
      image: { connectionId: null, connectionVersionId: null, model: null },
      video: { connectionId: toapisConn.connectionId, connectionVersionId: toapisConn.connectionVersionId, model: 'MiniMax-H3-Lite' },
      updatedAt: '2026-12-30T00:00:00Z',
    };

    const view1 = render(
      <WorkbenchSettings
        connection={toapisConn}
        models={h3OnlyCatalog}
        connections={[openConn, toapisConn]}
        purposeDefaults={explicitLiteDefaults}
        modelsByConnection={{ [openConn.connectionId]: openModels, [toapisConn.connectionId]: h3OnlyCatalog }}
        onSaved={vi.fn()}
        onModels={vi.fn()}
        onPurposeDefaultsSaved={vi.fn()}
        onConnectionRemoved={vi.fn()}
        general={<div />}
        about={<div />}
      />,
    );

    // Direction 1: saved Lite is absent, only MiniMax-H3 remains -> MUST keep MiniMax-H3-Lite, NEVER auto-switch to MiniMax-H3!
    expect(screen.getByLabelText('默认视频型号')).toHaveValue('MiniMax-H3-Lite');
    expect(screen.queryByText(/已预选·待保存/)).not.toBeInTheDocument();
    // Connection row MUST NOT claim 生效中·默认视频 when default model is absent
    expect(screen.queryByText('生效中·默认视频')).not.toBeInTheDocument();
    // Editing Image default to OpenSosen + flare MUST stay blocked from saving while Video default is unavailable
    fireEvent.change(screen.getByLabelText('默认图片连接'), { target: { value: openConn.connectionId } });
    expect(screen.getByLabelText('默认视频型号')).toHaveValue('MiniMax-H3-Lite');
    expect(screen.getByRole('button', { name: '保存默认设置' })).toBeDisabled();
    // Also P3: absent explicit default in ModelDisplaySettings MUST NOT render broken 移除旧选择 button
    expect(screen.queryByRole('button', { name: '移除旧选择 MiniMax-H3-Lite' })).not.toBeInTheDocument();
    expect(screen.getByText(/请先在上方更换或清空默认/)).toBeInTheDocument();
    view1.unmount();

    // Direction 2: async late catalog arrives listing ONLY MiniMax-H3-Lite when explicit saved default is MiniMax-H3 -> MUST keep MiniMax-H3!
    const liteOnlyLateCatalog: ConnectionModels = {
      ...toapisModels,
      displaySettings: {
        revision: 2,
        imageModels: [],
        videoModels: ['MiniMax-H3'],
        defaultImageModel: null,
        defaultVideoModel: 'MiniMax-H3',
        pricingGroup: null,
      },
      models: [
        { model: 'MiniMax-H3-Lite', visibility: 'visible', categories: ['video'], submissionEnabled: true, submissionEnabledByKind: { image: false, video: true } },
        { model: 'MiniMax-H3', visibility: 'absent', categories: ['video'], submissionEnabled: true, submissionEnabledByKind: { image: false, video: true } },
      ],
    };
    let resolveLate!: (res: Response) => void;
    const latePromise = new Promise<Response>(r => { resolveLate = r; });
    vi.stubGlobal('fetch', vi.fn(() => latePromise));

    const explicitH3Defaults: PurposeDefaults = {
      revision: 1,
      explicit: true,
      image: { connectionId: null, connectionVersionId: null, model: null },
      video: { connectionId: toapisConn.connectionId, connectionVersionId: toapisConn.connectionVersionId, model: 'MiniMax-H3' },
      updatedAt: '2026-12-30T00:00:00Z',
    };

    function LateHarness() {
      const [mMap, setMMap] = useState<Record<string, ConnectionModels | null>>({});
      return (
        <WorkbenchSettings
          connection={toapisConn}
          models={mMap[toapisConn.connectionId] ?? null}
          connections={[toapisConn]}
          purposeDefaults={explicitH3Defaults}
          modelsByConnection={mMap}
          onSaved={vi.fn()}
          onModels={(loaded, cid) => setMMap(prev => ({ ...prev, [cid || toapisConn.connectionId]: loaded }))}
          onPurposeDefaultsSaved={vi.fn()}
          onConnectionRemoved={vi.fn()}
          general={<div />}
          about={<div />}
        />
      );
    }

    render(<LateHarness />);
    resolveLate(Response.json(liteOnlyLateCatalog));
    await waitFor(() => expect(screen.getByText(/请先主动更换型号或清空|已未列出或不可用/)).toBeInTheDocument());
    expect(screen.getByLabelText('默认视频型号')).toHaveValue('MiniMax-H3');
    expect(screen.getByRole('button', { name: '保存默认设置' })).toBeDisabled();
    expect(saveDefaultsMock).not.toHaveBeenCalled();
  });

  it('P2-B & P3: switching managed connection prompts on unsaved display edits and displayOnly uses 保存显示设置 without duplicate/stale status', async () => {
    window.novaDesktop = {
      savePurposeDefaults: vi.fn(),
      getOutputDirectory: vi.fn(async () => ({ ok: true, displayName: '合成输出目录' })),
    } as never;
    vi.stubGlobal('fetch', vi.fn(async () => Response.json(openModels)));

    const defaults: PurposeDefaults = {
      revision: 1,
      explicit: true,
      image: { connectionId: null, connectionVersionId: null, model: null },
      video: { connectionId: toapisConn.connectionId, connectionVersionId: toapisConn.connectionVersionId, model: 'MiniMax-H3' },
      updatedAt: '2026-12-30T00:00:00Z',
    };

    render(
      <WorkbenchSettings
        connection={openConn}
        models={openModels}
        connections={[openConn, toapisConn]}
        purposeDefaults={defaults}
        modelsByConnection={{ [openConn.connectionId]: openModels, [toapisConn.connectionId]: toapisModels }}
        onSaved={vi.fn()}
        onModels={vi.fn()}
        onPurposeDefaultsSaved={vi.fn()}
        onConnectionRemoved={vi.fn()}
        general={<div />}
        about={<div />}
      />,
    );

    // Initial untouched displayOnly mode uses 保存显示设置 and does NOT falsely show 配置已保存
    expect(screen.getByRole('button', { name: '保存显示设置' })).toBeDisabled();
    expect(screen.queryByText('配置已保存')).not.toBeInTheDocument();

    // Uncheck flare -> dirty -> click 管理与编辑 on ToAPIs -> confirmation prompt appears!
    const flareCheck = screen.getByRole('checkbox', { name: '在生成页显示 gpt-image-2.5-flare' });
    expect(flareCheck).toBeChecked();
    fireEvent.click(flareCheck);
    expect(flareCheck).not.toBeChecked();

    const manageButtons = screen.getAllByRole('button', { name: '管理与编辑' });
    fireEvent.click(manageButtons[1]);
    expect(screen.getByRole('alertdialog', { name: '未保存的模型显示更改' })).toBeInTheDocument();

    // Choosing 留在当前 keeps OpenSosen active and preserves the unchecked flare edit!
    fireEvent.click(screen.getByRole('button', { name: '留在当前' }));
    expect(screen.queryByRole('alertdialog', { name: '未保存的模型显示更改' })).not.toBeInTheDocument();
    expect(screen.getByRole('checkbox', { name: '在生成页显示 gpt-image-2.5-flare' })).not.toBeChecked();

    // Clicking 管理与编辑 again and choosing 放弃修改并切换 switches to ToAPIs
    fireEvent.click(manageButtons[1]);
    fireEvent.click(screen.getByRole('button', { name: '放弃修改并切换' }));
    expect(screen.getByText('管理：ToAPIs 视频')).toBeInTheDocument();
  });

  it('P1-2 & P2-A: WorkbenchSettings syncs 401 health without marking active, blocks save, and manual refresh after cancel never resurrects old preset', async () => {
    const emptyDisplayCatalog: ConnectionModels = {
      ...toapisModels,
      displaySettings: {
        revision: 1,
        imageModels: [],
        videoModels: [],
        defaultImageModel: null,
        defaultVideoModel: null,
        pricingGroup: null,
      },
      models: [
        { model: 'MiniMax-H3-Lite', visibility: 'visible', categories: ['video'], submissionEnabled: true, submissionEnabledByKind: { image: false, video: true } },
        { model: 'MiniMax-H3', visibility: 'absent', categories: ['video'], submissionEnabled: true, submissionEnabledByKind: { image: false, video: true } },
      ],
    };
    const refreshedBothCatalog: ConnectionModels = {
      ...emptyDisplayCatalog,
      models: [
        { model: 'MiniMax-H3', visibility: 'visible', categories: ['video'], submissionEnabled: true, submissionEnabledByKind: { image: false, video: true } },
        { model: 'MiniMax-H3-Lite', visibility: 'visible', categories: ['video'], submissionEnabled: true, submissionEnabledByKind: { image: false, video: true } },
      ],
    };
    const rejectedConn: ConnectionSummary = {
      ...toapisConn,
      validationState: 'auth_rejected',
      errorCode: 'AUTH_REJECTED',
    };

    let checkMode: 'ok_both' | 'err_401' = 'ok_both';
    vi.stubGlobal('fetch', vi.fn(async (input: unknown, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith('/check') && init?.method === 'POST') {
        if (checkMode === 'err_401') {
          return Response.json({
            stale: false,
            cached: false,
            connection: rejectedConn,
            ...emptyDisplayCatalog,
            refreshError: 'AUTH_REJECTED',
          });
        }
        return Response.json({
          stale: false,
          cached: false,
          connection: toapisConn,
          ...refreshedBothCatalog,
        });
      }
      return Response.json(emptyDisplayCatalog);
    }));
    window.novaDesktop = {
      savePurposeDefaults: vi.fn(),
      getOutputDirectory: vi.fn(async () => ({ ok: true, displayName: '合成输出目录' })),
    } as never;

    const legacyEmptyDefaults: PurposeDefaults = {
      revision: 0,
      explicit: false,
      image: { connectionId: null, connectionVersionId: null, model: null },
      video: { connectionId: toapisConn.connectionId, connectionVersionId: toapisConn.connectionVersionId, model: null },
      updatedAt: null,
    };

    function RefreshHarness() {
      const [conns, setConns] = useState<ConnectionSummary[]>([toapisConn]);
      const [defs, setDefs] = useState<PurposeDefaults>(legacyEmptyDefaults);
      const [mMap, setMMap] = useState<Record<string, ConnectionModels | null>>({ [toapisConn.connectionId]: emptyDisplayCatalog });
      return (
        <WorkbenchSettings
          connection={conns[0]}
          models={mMap[conns[0].connectionId] ?? null}
          connections={conns}
          purposeDefaults={defs}
          modelsByConnection={mMap}
          onSaved={vi.fn()}
          onConnectionHealth={updated => setConns(prev => prev.map(c => c.connectionId === updated.connectionId ? updated : c))}
          onModels={(loaded, cid) => setMMap(prev => ({ ...prev, [cid || toapisConn.connectionId]: loaded }))}
          onPurposeDefaultsSaved={next => setDefs(next)}
          onConnectionRemoved={vi.fn()}
          general={<div />}
          about={<div />}
        />
      );
    }

    render(<RefreshHarness />);

    // 1. Initially Lite is preselected; click 取消修改 -> model becomes empty
    expect(screen.getByLabelText('默认视频型号')).toHaveValue('MiniMax-H3-Lite');
    fireEvent.click(screen.getByRole('button', { name: '取消修改' }));
    expect(screen.getByLabelText('默认视频型号')).toHaveValue('');

    // 2. Click 刷新模型 while upstream now returns BOTH MiniMax-H3 and MiniMax-H3-Lite -> MUST NOT resurrect MiniMax-H3 or mark 生效中!
    fireEvent.click(screen.getByRole('button', { name: '刷新模型' }));
    await waitFor(() => expect(screen.getByText(/模型列表已更新/)).toBeInTheDocument());
    expect(screen.getByLabelText('默认视频型号')).toHaveValue('');
    expect(screen.queryByText('生效中·默认视频')).not.toBeInTheDocument();

    // 3. Subsequent refresh hits 401 -> connection health syncs to auth_rejected, Save is disabled, cached Lite stays viewable
    checkMode = 'err_401';
    fireEvent.click(screen.getByRole('button', { name: '刷新模型' }));
    await waitFor(() => expect(screen.getByText(/凭据验证失败（已拒绝）/)).toBeInTheDocument());
    expect(screen.getByRole('button', { name: '保存默认设置' })).toBeDisabled();
    expect(screen.getByRole('checkbox', { name: '在生成页显示 MiniMax-H3-Lite' })).toBeInTheDocument();
  });

  it('P1-provider: saved default connection switched to unsupported preset (ToAPIs) retains identity+model, blocks cross-purpose save even after cancel, handles dual-purpose same connection, and allows explicit clear or replacement', async () => {
    const connAAsToapis: ConnectionSummary = {
      ...openConn,
      provider: 'toapis',
      baseUrl: 'https://api.toapis.cn/v1',
      routeSupported: false,
      route: null,
      routeRevision: null,
      supportsImage: false,
      supportsVideo: true,
      connectionVersionId: '11111111-1111-4111-8111-cccccccccccc',
    };
    const connC: ConnectionSummary = {
      ...openConn,
      connectionId: '33333333-3333-4333-8333-333333333333',
      connectionVersionId: '33333333-3333-4333-8333-dddddddddddd',
      displayName: 'OpenSosen 备用图',
    };
    const saveDefaultsMock = vi.fn(async input => ({
      ok: true,
      purposeDefaults: {
        revision: 2,
        explicit: true,
        image: input.imageConnectionId
          ? { connectionId: input.imageConnectionId, connectionVersionId: connC.connectionVersionId, model: input.imageModel }
          : { connectionId: null, connectionVersionId: null, model: null },
        video: input.videoConnectionId
          ? { connectionId: input.videoConnectionId, connectionVersionId: toapisConn.connectionVersionId, model: input.videoModel }
          : { connectionId: null, connectionVersionId: null, model: null },
        updatedAt: '2026-12-30T00:00:00Z',
      },
      connections: [connAAsToapis, toapisConn, connC],
    }));
    window.novaDesktop = {
      savePurposeDefaults: saveDefaultsMock,
      getOutputDirectory: vi.fn(async () => ({ ok: true, displayName: '合成输出目录' })),
    } as never;
    vi.stubGlobal('fetch', vi.fn(async () => Response.json(toapisModels)));

    const savedDualDefaults: PurposeDefaults = {
      revision: 1,
      explicit: true,
      image: { connectionId: connAAsToapis.connectionId, connectionVersionId: openConn.connectionVersionId, model: 'gpt-image-2.5-flare' },
      video: { connectionId: toapisConn.connectionId, connectionVersionId: toapisConn.connectionVersionId, model: 'MiniMax-H3-Lite' },
      updatedAt: '2026-12-30T00:00:00Z',
    };

    const view1 = render(
      <WorkbenchSettings
        connection={toapisConn}
        models={toapisModels}
        connections={[connAAsToapis, toapisConn, connC]}
        purposeDefaults={savedDualDefaults}
        modelsByConnection={{
          [connAAsToapis.connectionId]: toapisModels,
          [toapisConn.connectionId]: toapisModels,
          [connC.connectionId]: openModels,
        }}
        onSaved={vi.fn()}
        onModels={vi.fn()}
        onPurposeDefaultsSaved={vi.fn()}
        onConnectionRemoved={vi.fn()}
        general={<div />}
        about={<div />}
      />,
    );

    // 1. A (now ToAPIs) is retained as unavailable option (NOT silently cleared to '') with original model flare preserved!
    const imgConnSel = screen.getByLabelText('默认图片连接');
    const imgModelSel = screen.getByLabelText('默认图片型号');
    expect(imgConnSel).toHaveValue(connAAsToapis.connectionId);
    expect(imgModelSel).toHaveValue('gpt-image-2.5-flare');
    expect(screen.getByText('原连接不支持')).toBeInTheDocument();

    // 2. Editing ONLY B's video model to MiniMax-H3 MUST keep Save DISABLED (never silently sends image=null!)
    fireEvent.change(screen.getByLabelText('默认视频型号'), { target: { value: 'MiniMax-H3' } });
    expect(screen.getByRole('button', { name: '保存默认设置' })).toBeDisabled();
    expect(screen.getByText(/无法保存：.*不支持图片/)).toBeInTheDocument();

    // 3. Clicking 取消修改 MUST keep A retained (NOT cleared to '')
    fireEvent.click(screen.getByRole('button', { name: '取消修改' }));
    expect(imgConnSel).toHaveValue(connAAsToapis.connectionId);
    expect(imgModelSel).toHaveValue('gpt-image-2.5-flare');
    expect(screen.getByRole('button', { name: '保存默认设置' })).toBeDisabled();

    // 4. Explicitly clearing Image ('') allows saving Video=MiniMax-H3 with intentional image=null!
    fireEvent.change(screen.getByLabelText('默认视频型号'), { target: { value: 'MiniMax-H3' } });
    fireEvent.change(imgConnSel, { target: { value: '' } });
    // After clearing, ToAPIs A must NOT remain as a selectable image candidate!
    expect(imgConnSel.querySelector(`option[value="${connAAsToapis.connectionId}"]`)).toBeNull();
    expect(screen.getByRole('button', { name: '保存默认设置' })).toBeEnabled();
    fireEvent.click(screen.getByRole('button', { name: '保存默认设置' }));
    await waitFor(() => expect(saveDefaultsMock).toHaveBeenCalledTimes(1));
    expect(saveDefaultsMock).toHaveBeenCalledWith(expect.objectContaining({
      imageConnectionId: null,
      imageModel: null,
      videoConnectionId: toapisConn.connectionId,
      videoModel: 'MiniMax-H3',
    }));
    view1.unmount();

    // 5. Same connection A originally serving BOTH image (flare) and video (grok) switched to ToAPIs -> BOTH blocked!
    const sameConnBothDefaults: PurposeDefaults = {
      revision: 1,
      explicit: true,
      image: { connectionId: connAAsToapis.connectionId, connectionVersionId: openConn.connectionVersionId, model: 'gpt-image-2.5-flare' },
      video: { connectionId: connAAsToapis.connectionId, connectionVersionId: openConn.connectionVersionId, model: 'grok-imagine-video-1.5-6s' },
      updatedAt: '2026-12-30T00:00:00Z',
    };
    const view2 = render(
      <WorkbenchSettings
        connection={connAAsToapis}
        models={toapisModels}
        connections={[connAAsToapis]}
        purposeDefaults={sameConnBothDefaults}
        modelsByConnection={{ [connAAsToapis.connectionId]: { ...toapisModels, connectionVersionId: connAAsToapis.connectionVersionId } }}
        onSaved={vi.fn()}
        onModels={vi.fn()}
        onPurposeDefaultsSaved={vi.fn()}
        onConnectionRemoved={vi.fn()}
        general={<div />}
        about={<div />}
      />,
    );
    expect(screen.getByLabelText('默认图片连接')).toHaveValue(connAAsToapis.connectionId);
    expect(screen.getByLabelText('默认图片型号')).toHaveValue('gpt-image-2.5-flare');
    expect(screen.getByLabelText('默认视频型号')).toHaveValue('grok-imagine-video-1.5-6s');
    expect(screen.getByRole('button', { name: '保存默认设置' })).toBeDisabled();
    view2.unmount();
  });

  it('P3: after 401/502 failure, ModelDisplaySettings keeps protection with 已配置·需验证 badge (not 默认使用中) and clears stale save notice', async () => {
    const savedDefaults: PurposeDefaults = {
      revision: 1,
      explicit: true,
      image: { connectionId: null, connectionVersionId: null, model: null },
      video: { connectionId: toapisConn.connectionId, connectionVersionId: toapisConn.connectionVersionId, model: 'MiniMax-H3-Lite' },
      updatedAt: '2026-12-30T00:00:00Z',
    };
    const saveDefaultsMock = vi.fn(async () => ({
      ok: true,
      purposeDefaults: { ...savedDefaults, revision: 2 },
      connections: [toapisConn],
    }));
    const rejectedConn: ConnectionSummary = {
      ...toapisConn,
      validationState: 'auth_rejected',
      errorCode: 'AUTH_REJECTED',
    };
    vi.stubGlobal('fetch', vi.fn(async (input: unknown, init?: RequestInit) => {
      if (String(input).endsWith('/check') && init?.method === 'POST') {
        return Response.json({
          stale: false,
          cached: false,
          connection: rejectedConn,
          ...toapisModels,
          refreshError: 'AUTH_REJECTED',
        });
      }
      return Response.json(toapisModels);
    }));
    window.novaDesktop = {
      savePurposeDefaults: saveDefaultsMock,
      getOutputDirectory: vi.fn(async () => ({ ok: true, displayName: '合成输出目录' })),
    } as never;

    function StaleNoticeHarness() {
      const [conns, setConns] = useState<ConnectionSummary[]>([toapisConn]);
      const [defs, setDefs] = useState<PurposeDefaults>({
        ...savedDefaults,
        video: { ...savedDefaults.video, model: 'MiniMax-H3' },
      });
      return (
        <WorkbenchSettings
          connection={conns[0]}
          models={toapisModels}
          connections={conns}
          purposeDefaults={defs}
          modelsByConnection={{ [toapisConn.connectionId]: toapisModels }}
          onSaved={vi.fn()}
          onConnectionHealth={u => setConns([u])}
          onModels={vi.fn()}
          onPurposeDefaultsSaved={next => setDefs(next)}
          onConnectionRemoved={vi.fn()}
          general={<div />}
          about={<div />}
        />
      );
    }

    render(<StaleNoticeHarness />);
    // 1. Save MiniMax-H3-Lite -> notice 默认设置已保存 appears
    fireEvent.change(screen.getByLabelText('默认视频型号'), { target: { value: 'MiniMax-H3-Lite' } });
    fireEvent.click(screen.getByRole('button', { name: '保存默认设置' }));
    await waitFor(() => expect(screen.getByText('默认设置已保存。')).toBeInTheDocument());
    expect(screen.getByText('默认使用中')).toBeInTheDocument();

    // 2. Refresh returns 401 -> stale 默认设置已保存 notice disappears, bottom badge changes to 已配置·需验证, checkbox remains disabled & protected!
    fireEvent.click(screen.getByRole('button', { name: '刷新模型' }));
    await waitFor(() => expect(screen.queryByText('默认设置已保存。')).not.toBeInTheDocument());
    expect(screen.queryByText('默认使用中')).not.toBeInTheDocument();
    expect(screen.getAllByText('已配置·需验证').length).toBeGreaterThanOrEqual(2);
    // r8 polish #1: row status MUST NOT say 可使用 when connection is unverified/401
    expect(screen.queryByText('可使用')).not.toBeInTheDocument();
    expect(screen.getAllByText('需验证').length).toBeGreaterThanOrEqual(1);
    const liteCb = screen.getByRole('checkbox', { name: '在生成页显示 MiniMax-H3-Lite' });
    expect(liteCb).toBeChecked();
    expect(liteCb).toBeDisabled();
  });

  it('r8 polish #2: recovering from 401 back to verified at same revision does NOT resurrect prior 默认设置已保存 notice', async () => {
    const savedDefaults: PurposeDefaults = {
      revision: 1,
      explicit: true,
      image: { connectionId: null, connectionVersionId: null, model: null },
      video: { connectionId: toapisConn.connectionId, connectionVersionId: toapisConn.connectionVersionId, model: 'MiniMax-H3-Lite' },
      updatedAt: '2026-12-30T00:00:00Z',
    };
    const saveDefaultsMock = vi.fn(async () => ({
      ok: true,
      purposeDefaults: { ...savedDefaults, revision: 2 },
      connections: [toapisConn],
    }));
    let failNext = true;
    vi.stubGlobal('fetch', vi.fn(async (input: unknown, init?: RequestInit) => {
      if (String(input).endsWith('/check') && init?.method === 'POST') {
        if (failNext) {
          failNext = false;
          return Response.json({
            stale: false,
            cached: false,
            connection: { ...toapisConn, validationState: 'auth_rejected', errorCode: 'AUTH_REJECTED' },
            ...toapisModels,
            refreshError: 'AUTH_REJECTED',
          });
        }
        return Response.json({
          stale: false,
          cached: false,
          connection: { ...toapisConn, validationState: 'verified', errorCode: null },
          ...toapisModels,
          refreshError: null,
        });
      }
      return Response.json(toapisModels);
    }));
    window.novaDesktop = {
      savePurposeDefaults: saveDefaultsMock,
      getOutputDirectory: vi.fn(async () => ({ ok: true, displayName: '合成输出目录' })),
    } as never;

    function RecoveryHarness() {
      const [conns, setConns] = useState<ConnectionSummary[]>([toapisConn]);
      const [defs, setDefs] = useState<PurposeDefaults>({
        ...savedDefaults,
        video: { ...savedDefaults.video, model: 'MiniMax-H3' },
      });
      return (
        <WorkbenchSettings
          connection={conns[0]}
          models={toapisModels}
          connections={conns}
          purposeDefaults={defs}
          modelsByConnection={{ [toapisConn.connectionId]: toapisModels }}
          onSaved={vi.fn()}
          onConnectionHealth={u => setConns([u])}
          onModels={vi.fn()}
          onPurposeDefaultsSaved={next => setDefs(next)}
          onConnectionRemoved={vi.fn()}
          general={<div />}
          about={<div />}
        />
      );
    }

    render(<RecoveryHarness />);
    fireEvent.change(screen.getByLabelText('默认视频型号'), { target: { value: 'MiniMax-H3-Lite' } });
    fireEvent.click(screen.getByRole('button', { name: '保存默认设置' }));
    await waitFor(() => expect(screen.getByText('默认设置已保存。')).toBeInTheDocument());

    // Fail with 401 -> notice permanently dismissed
    fireEvent.click(screen.getByRole('button', { name: '刷新模型' }));
    await waitFor(() => expect(screen.queryByText('默认设置已保存。')).not.toBeInTheDocument());

    // Recover back to verified at same revision 2 -> stale save notice MUST NOT resurrect!
    fireEvent.click(screen.getByRole('button', { name: '刷新模型' }));
    await waitFor(() => expect(screen.getByText('默认使用中')).toBeInTheDocument());
    expect(screen.queryByText('默认设置已保存。')).not.toBeInTheDocument();
  });

  it('ToAPIs dynamic catalog: Lite-only shows ONLY Lite (no H3/Highspeed/empty image panel); discovered non-H3 & image models render safely with docs modal, balance, and exact DraftEditor 9.1432 credits (~¥0.32)', async () => {
    const litePrices = [
      {
        chargeType: 'per_second',
        unit: 'second',
        priceBasis: 'output_seconds',
        group: 'default',
        unitPrice: '0.011429',
        inputUnitPrice: null,
        inputImageUnitPrice: '0.009286',
        freeInputImageCount: 5,
        conditions: { duration: 5, input_image_count: 0, input_video_duration_seconds: 0, resolution: '480P' },
      },
      {
        chargeType: 'per_second',
        unit: 'second',
        priceBasis: 'output_seconds',
        group: 'default',
        unitPrice: '0.018571',
        inputUnitPrice: null,
        inputImageUnitPrice: '0.009286',
        freeInputImageCount: 5,
        conditions: { duration: 5, input_image_count: 0, input_video_duration_seconds: 0, resolution: '768P' },
      },
    ];
    const liteOnlyMcpCatalog: ConnectionModels = {
      ...toapisModels,
      catalogSource: 'mcp',
      toapisCreditsPerUsd: 200,
      displaySettings: {
        revision: 0,
        imageModels: [],
        videoModels: ['MiniMax-H3-Lite'],
        defaultImageModel: null,
        defaultVideoModel: 'MiniMax-H3-Lite',
        pricingGroup: null,
      },
      models: [
        {
          model: 'MiniMax-H3-Lite',
          visibility: 'visible',
          categories: ['video'],
          submissionEnabled: true,
          submissionEnabledByKind: { image: false, video: true },
          docsAvailable: true,
          dynamicPrices: litePrices,
          priceCurrency: 'USD',
        },
      ],
    };
    const accountSnap = {
      connectionVersionId: toapisConn.connectionVersionId,
      stale: false,
      cached: false,
      balance: {
        creditsPerUsd: 200,
        account: { remainCredits: 1200, usedCredits: 80, remainBalance: 6, usedBalance: 0.4 },
        key: { remainCredits: 0, usedCredits: 0, unlimited: true },
      },
      usageToday: { start: '2026-12-30T00:00:00+08:00', end: '2026-12-30T12:00:00+08:00', count: 3, costUsd: 0.09, credits: 18, models: [] },
      fetchedAt: '2026-12-30T12:00:00Z',
      balanceError: null,
      usageError: null,
      cnyPerCreditRef: 0.035,
    };

    // Part A: Lite-only Key shows ONLY MiniMax-H3-Lite, NO H3/Highspeed, NO empty Image section!
    const viewA = render(
      <WorkbenchSettings
        connection={toapisConn}
        models={liteOnlyMcpCatalog}
        connections={[toapisConn]}
        purposeDefaults={{
          revision: 0,
          explicit: false,
          image: { connectionId: null, connectionVersionId: null, model: null },
          video: { connectionId: null, connectionVersionId: null, model: null },
          updatedAt: null,
        }}
        modelsByConnection={{ [toapisConn.connectionId]: liteOnlyMcpCatalog }}
        toapisAccountByConnection={{ [toapisConn.connectionId]: accountSnap }}
        onRefreshToapisAccount={vi.fn()}
        onSaved={vi.fn()}
        onModels={vi.fn()}
        onPurposeDefaultsSaved={vi.fn()}
        onConnectionRemoved={vi.fn()}
        general={<div />}
        about={<div />}
      />,
    );
    expect(screen.getByText('可用 1 个 / 共 1 个')).toBeInTheDocument();
    expect(screen.getByText('1200 积分')).toBeInTheDocument();
    expect(screen.getByText('不限')).toBeInTheDocument();
    expect(screen.getByText('18 积分 · 3 次')).toBeInTheDocument();
    expect(screen.queryByRole('region', { name: '图片模型' })).not.toBeInTheDocument();
    expect(screen.queryByText('MiniMax-H3')).not.toBeInTheDocument();
    expect(screen.queryByText('MiniMax-H3-Highspeed')).not.toBeInTheDocument();
    viewA.unmount();

    // Part B: Discovered non-H3 video + image models + historical absent default + safe docs dialog
    vi.stubGlobal('fetch', vi.fn(async (input: unknown) => {
      const url = String(input);
      if (url.includes('/toapis/docs')) {
        return Response.json({
          connectionVersionId: toapisConn.connectionVersionId,
          model: 'kling-v2-master',
          stale: false,
          cached: false,
          fetchedAt: '2026-12-30T12:00:00Z',
          docs: {
            model: 'kling-v2-master',
            sourceUrl: 'https://docs.toapis.cn/models/kling-v2',
            language: 'zh-CN',
            stale: false,
            notice: '家族共用文档',
            markdown: '# Kling V2 参数说明\n仅展示，不执行脚本 <script>alert(1)</script>',
          },
        });
      }
      return Response.json(liteOnlyMcpCatalog);
    }));
    const expandedCatalog: ConnectionModels = {
      ...liteOnlyMcpCatalog,
      displaySettings: {
        revision: 2,
        imageModels: [],
        videoModels: ['MiniMax-H3-Lite', 'MiniMax-H3'],
        defaultImageModel: null,
        defaultVideoModel: 'MiniMax-H3-Lite',
        pricingGroup: null,
      },
      models: [
        ...liteOnlyMcpCatalog.models,
        {
          model: 'kling-v2-master',
          visibility: 'visible',
          categories: ['video'],
          submissionEnabled: false,
          submissionEnabledByKind: { image: false, video: false },
          docsAvailable: true,
          dynamicPrices: [],
          priceCurrency: 'USD',
        },
        {
          model: 'flux-2-pro',
          visibility: 'visible',
          categories: ['image'],
          submissionEnabled: false,
          submissionEnabledByKind: { image: false, video: false },
          docsAvailable: true,
          dynamicPrices: [{ chargeType: 'per_image', unit: 'image', priceBasis: 'output_images', group: 'default', unitPrice: '0.05', inputUnitPrice: null, inputImageUnitPrice: null, freeInputImageCount: null, conditions: null }],
          priceCurrency: 'USD',
        },
        {
          model: 'MiniMax-H3',
          visibility: 'absent',
          historical: true,
          categories: ['video'],
          submissionEnabled: true,
          submissionEnabledByKind: { image: false, video: true },
        },
      ],
    };
    const zeroKeyAccount = {
      ...accountSnap,
      balance: { ...accountSnap.balance, key: { remainCredits: 0, usedCredits: 50, unlimited: false } },
    };
    const viewB = render(
      <WorkbenchSettings
        connection={toapisConn}
        models={expandedCatalog}
        connections={[toapisConn]}
        purposeDefaults={{
          revision: 1,
          explicit: true,
          image: { connectionId: null, connectionVersionId: null, model: null },
          video: { connectionId: toapisConn.connectionId, connectionVersionId: toapisConn.connectionVersionId, model: 'MiniMax-H3-Lite' },
          updatedAt: '2026-12-30T12:00:00Z',
        }}
        modelsByConnection={{ [toapisConn.connectionId]: expandedCatalog }}
        toapisAccountByConnection={{ [toapisConn.connectionId]: zeroKeyAccount }}
        onSaved={vi.fn()}
        onModels={vi.fn()}
        onPurposeDefaultsSaved={vi.fn()}
        onConnectionRemoved={vi.fn()}
        general={<div />}
        about={<div />}
      />,
    );
    // Live video count excludes absent MiniMax-H3! (1 ready Lite + 1 unadapted kling-v2-master = 2 total)
    expect(screen.getByText('可用 1 个 / 共 2 个')).toBeInTheDocument();
    // Image section appears ONLY when discovered image models exist, clearly labeled 仅展示
    expect(screen.getByRole('region', { name: '图片模型' })).toBeInTheDocument();
    expect(screen.getByText('发现 1 个（暂未适配生成）')).toBeInTheDocument();
    expect(screen.getByText('10 积分/张')).toBeInTheDocument();
    // Key 0 credits distinguished from 不限
    expect(screen.getByText('0 积分')).toBeInTheDocument();
    // Unadapted models have disabled checkboxes and 暂未适配 status
    expect(screen.getByRole('checkbox', { name: '在生成页显示 kling-v2-master' })).toBeDisabled();
    expect(screen.getByRole('checkbox', { name: '在生成页显示 flux-2-pro' })).toBeDisabled();
    expect(screen.getAllByText('暂未适配').length).toBeGreaterThanOrEqual(2);
    // Historical absent non-default item is isolated in 历史失效项 strip
    expect(screen.getByLabelText('历史失效项')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '移除旧选择 MiniMax-H3' })).toBeInTheDocument();
    // On-demand docs viewer opens safely as plain text (no script tag executed)
    fireEvent.click(screen.getByRole('button', { name: '查看 kling-v2-master 参数文档' }));
    await waitFor(() => expect(screen.getByRole('dialog', { name: 'kling-v2-master 参数文档' })).toBeInTheDocument());
    expect(screen.getByText(/Kling V2 参数说明/)).toBeInTheDocument();
    expect(screen.getByText(/家族共用文档/)).toBeInTheDocument();
    viewB.unmount();

    // Part C: DraftEditor renders exact structured MCP estimate 9.1432 积分 · 约 ¥0.32 for Lite 480P 4s 2-image + available credits
    const refImg = (i: number) => ({
      assetId: `ref-${i}`,
      kind: 'image' as const,
      displayName: `ref-${i}.png`,
      mimeType: 'image/png',
      byteLength: 4096,
      sha256: 'a'.repeat(64),
      validationState: 'verified' as const,
      width: 512,
      height: 512,
      availability: 'available' as const,
      previewUrl: `/api/nova/assets/ref-${i}/content`,
      createdAt: '2026-12-30T00:00:00Z',
    });
    const viewC = render(
      <DraftEditor
        draft={{
          mode: 'video.multi_reference',
          prompt: '动态价格测试',
          model: 'MiniMax-H3-Lite',
          parameters: { seconds: 4, resolution: '480P', aspectRatio: '16:9' },
          sourceConnectionId: toapisConn.connectionId,
          inputAssets: [refImg(1), refImg(2)],
          revision: 1,
          updatedAt: '2026-12-30T12:00:00Z',
        }}
        connection={toapisConn}
        models={liteOnlyMcpCatalog}
        preferredModel="MiniMax-H3-Lite"
        toapisAccount={accountSnap}
        saving={false}
        onChange={vi.fn()}
        onConfigure={vi.fn()}
        onRetry={vi.fn()}
        onReload={vi.fn()}
        onSubmit={vi.fn()}
      />,
    );
    expect(screen.getByText('9.1432 积分 · 约 ¥0.32')).toBeInTheDocument();
    expect(screen.getByText('可用积分：Key 不限（账户 1200）')).toBeInTheDocument();
    expect(screen.getByText(/¥0.035\/积分/)).toBeInTheDocument();
    viewC.unmount();

    // Part D: Ambiguous multi-group structured price shows 暂无法估算 (never guesses or fakes 0)
    const ambiguousCatalog: ConnectionModels = {
      ...liteOnlyMcpCatalog,
      models: [{
        ...liteOnlyMcpCatalog.models[0],
        dynamicPrices: [
          ...litePrices,
          { ...litePrices[0], group: 'vip', unitPrice: '0.008000' },
        ],
      }],
    };
    const viewD = render(
      <DraftEditor
        draft={{
          mode: 'video.multi_reference',
          prompt: '分组歧义不猜价',
          model: 'MiniMax-H3-Lite',
          parameters: { seconds: 4, resolution: '480P', aspectRatio: '16:9' },
          sourceConnectionId: toapisConn.connectionId,
          inputAssets: [refImg(1), refImg(2)],
          revision: 1,
          updatedAt: '2026-12-30T12:00:00Z',
        }}
        connection={toapisConn}
        models={ambiguousCatalog}
        preferredModel="MiniMax-H3-Lite"
        toapisAccount={accountSnap}
        saving={false}
        onChange={vi.fn()}
        onConfigure={vi.fn()}
        onRetry={vi.fn()}
        onReload={vi.fn()}
        onSubmit={vi.fn()}
      />,
    );
    expect(screen.getByText('暂无法估算')).toBeInTheDocument();
    expect(screen.getByText(/当前型号存在复杂计费条件、附加收费项、缺价或分组歧义/)).toBeInTheDocument();
    viewD.unmount();
  });

  it('R9 UI regressions: unverified ToAPIs disables generate button & shows 0 available + stale notice; unknown usage count stays 次数未知; zero key balance warns without disabling; 350 rate & missing rate behave accurately', () => {
    const litePrices = [{
      chargeType: 'per_second',
      unit: 'second',
      priceBasis: 'output_seconds',
      group: 'default',
      unitPrice: '0.011429',
      inputUnitPrice: null,
      inputImageUnitPrice: '0.009286',
      freeInputImageCount: 5,
      conditions: { duration: 5, input_image_count: 0, input_video_duration_seconds: 0, resolution: '480P' },
    }];
    const catalog: ConnectionModels = {
      ...toapisModels,
      catalogSource: 'mcp',
      toapisCreditsPerUsd: null,
      models: [{
        model: 'MiniMax-H3-Lite',
        visibility: 'visible',
        categories: ['video'],
        authorizedCategories: ['video'],
        submissionEnabled: true,
        submissionEnabledByKind: { image: false, video: true },
        docsAvailable: true,
        dynamicPrices: litePrices,
        priceCurrency: 'USD',
        dynamicPricesByKind: { video: litePrices, image: null },
        priceCurrencyByKind: { video: 'USD', image: null },
      }],
    };
    const unavailableConn: ConnectionSummary = {
      ...toapisConn,
      validationState: 'unavailable',
      errorCode: 'CONNECTION_UNAVAILABLE',
    };

    // 1. Settings: unavailable ToAPIs shows 可用 0 个 / 共 1 个（旧目录只读）and 旧目录（需验证）, plus unknown count => 14 积分 · 次数未知 (not 0 次!)
    const partialUsageAccount = {
      connectionVersionId: toapisConn.connectionVersionId,
      stale: false,
      cached: false,
      balance: { creditsPerUsd: 350, account: { remainCredits: 1200, usedCredits: 0, remainBalance: 3, usedBalance: 0 }, key: { remainCredits: 0, usedCredits: 0, unlimited: false } },
      usageToday: { start: '2026-12-30T00:00:00+08:00', end: '2026-12-30T12:00:00+08:00', count: null, costUsd: null, credits: 14, models: [] },
      fetchedAt: '2026-12-30T12:00:00Z',
      balanceError: null,
      usageError: null,
      cnyPerCreditRef: 0.035,
    };
    const view1 = render(
      <WorkbenchSettings
        connection={unavailableConn}
        models={catalog}
        connections={[unavailableConn]}
        purposeDefaults={{
          revision: 1,
          explicit: true,
          image: { connectionId: null, connectionVersionId: null, model: null },
          video: { connectionId: unavailableConn.connectionId, connectionVersionId: unavailableConn.connectionVersionId, model: 'MiniMax-H3-Lite' },
          updatedAt: '2026-12-30T00:00:00Z',
        }}
        modelsByConnection={{ [unavailableConn.connectionId]: catalog }}
        toapisAccountByConnection={{ [unavailableConn.connectionId]: partialUsageAccount }}
        onSaved={vi.fn()}
        onModels={vi.fn()}
        onPurposeDefaultsSaved={vi.fn()}
        onConnectionRemoved={vi.fn()}
        general={<div />}
        about={<div />}
      />,
    );
    expect(screen.getByText('可用 0 个 / 共 1 个（旧目录只读）')).toBeInTheDocument();
    expect(screen.getByText('旧目录（需验证）')).toBeInTheDocument();
    expect(screen.getByText('14 积分 · 次数未知')).toBeInTheDocument();
    expect(screen.queryByText('14 积分 · 0 次')).not.toBeInTheDocument();
    view1.unmount();

    // 2. DraftEditor when ToAPIs is unavailable (503/502): Generate button is DISABLED and price does NOT claim real-time!
    const view2 = render(
      <DraftEditor
        draft={{
          mode: 'video.text',
          prompt: '测试失效阻断',
          model: 'MiniMax-H3-Lite',
          parameters: { seconds: 4, resolution: '480P', aspectRatio: '16:9' },
          sourceConnectionId: unavailableConn.connectionId,
          inputAssets: [],
          revision: 1,
          updatedAt: '2026-12-30T12:00:00Z',
        }}
        connection={unavailableConn}
        models={catalog}
        preferredModel="MiniMax-H3-Lite"
        toapisAccount={partialUsageAccount}
        saving={false}
        onChange={vi.fn()}
        onConfigure={vi.fn()}
        onRetry={vi.fn()}
        onReload={vi.fn()}
        onSubmit={vi.fn()}
      />,
    );
    expect(screen.getByRole('button', { name: '生成视频' })).toBeDisabled();
    expect(screen.getByText('暂不可用（需重新验证）')).toBeInTheDocument();
    expect(screen.queryByText(/实时结构化价格/)).not.toBeInTheDocument();
    view2.unmount();

    // 3. DraftEditor verified with 350 rate + Key remaining 0: shows 16.0006 积分 · 约 ¥0.56, warns about 0 balance, keeps button ENABLED!
    const view3 = render(
      <DraftEditor
        draft={{
          mode: 'video.text',
          prompt: '350汇率与零余额提醒',
          model: 'MiniMax-H3-Lite',
          parameters: { seconds: 4, resolution: '480P', aspectRatio: '16:9' },
          sourceConnectionId: toapisConn.connectionId,
          inputAssets: [],
          revision: 1,
          updatedAt: '2026-12-30T12:00:00Z',
        }}
        connection={toapisConn}
        models={catalog}
        preferredModel="MiniMax-H3-Lite"
        toapisAccount={partialUsageAccount}
        saving={false}
        onChange={vi.fn()}
        onConfigure={vi.fn()}
        onRetry={vi.fn()}
        onReload={vi.fn()}
        onSubmit={vi.fn()}
      />,
    );
    expect(screen.getByText('16.0006 积分 · 约 ¥0.56')).toBeInTheDocument();
    expect(screen.getByText(/当前 Key 剩余积分为 0/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '生成视频' })).toBeEnabled();
    view3.unmount();

    // 4. DraftEditor verified BEFORE balance rate is loaded (creditsPerUsd: null): refuses to guess 200!
    const view4 = render(
      <DraftEditor
        draft={{
          mode: 'video.text',
          prompt: '未知汇率不猜200',
          model: 'MiniMax-H3-Lite',
          parameters: { seconds: 4, resolution: '480P', aspectRatio: '16:9' },
          sourceConnectionId: toapisConn.connectionId,
          inputAssets: [],
          revision: 1,
          updatedAt: '2026-12-30T12:00:00Z',
        }}
        connection={toapisConn}
        models={catalog}
        preferredModel="MiniMax-H3-Lite"
        toapisAccount={null}
        saving={false}
        onChange={vi.fn()}
        onConfigure={vi.fn()}
        onRetry={vi.fn()}
        onReload={vi.fn()}
        onSubmit={vi.fn()}
      />,
    );
    expect(screen.getByText('暂无法估算')).toBeInTheDocument();
    expect(screen.getByText(/尚未获取到账户积分汇率/)).toBeInTheDocument();
    view4.unmount();
  });

  it('R10: same-version balance omitting creditsPerUsd clears stale 200 rate, yesterday usage shows 未知, and invalid structured price blocks estimate', () => {
    const todayKey = (() => {
      const d = new Date();
      return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    })();
    const catalogWithStale200: ConnectionModels = {
      ...toapisModels,
      catalogSource: 'mcp',
      toapisCreditsPerUsd: 200,
      models: [
        {
          model: 'MiniMax-H3-Lite',
          visibility: 'visible',
          categories: ['video'],
          authorizedCategories: ['video'],
          submissionEnabled: true,
          submissionEnabledByKind: { image: false, video: true },
          docsAvailable: true,
          priceCurrency: 'USD',
          dynamicPrices: [
            { chargeType: 'per_second', unit: 'second', priceBasis: 'output_seconds', group: 'default', unitPrice: '0.011429', inputUnitPrice: '0.011429', conditions: { duration: 5, input_image_count: 0, input_video_duration_seconds: 0, resolution: '480P' }, freeInputImageCount: 5, inputImageUnitPrice: '0.009286' },
            { chargeType: 'per_second', unit: 'second', priceBasis: 'output_seconds', group: 'default', unitPrice: '0.018571', inputUnitPrice: '0.018571', conditions: { duration: 5, input_image_count: 0, input_video_duration_seconds: 0, resolution: '768P' }, freeInputImageCount: 5, inputImageUnitPrice: '0.009286' },
          ],
          dynamicPricesByKind: {
            video: [
              { chargeType: 'per_second', unit: 'second', priceBasis: 'output_seconds', group: 'default', unitPrice: '0.011429', inputUnitPrice: '0.011429', conditions: { duration: 5, input_image_count: 0, input_video_duration_seconds: 0, resolution: '480P' }, freeInputImageCount: 5, inputImageUnitPrice: '0.009286' },
              { chargeType: 'per_second', unit: 'second', priceBasis: 'output_seconds', group: 'default', unitPrice: '0.018571', inputUnitPrice: '0.018571', conditions: { duration: 5, input_image_count: 0, input_video_duration_seconds: 0, resolution: '768P' }, freeInputImageCount: 5, inputImageUnitPrice: '0.009286' },
            ],
            image: null,
          },
          priceCurrencyByKind: { video: 'USD', image: null },
        },
      ],
    };

    const newerAccountWithoutRate: ToapisAccountSnapshot = {
      connectionVersionId: toapisConn.connectionVersionId,
      stale: false,
      cached: false,
      balance: {
        creditsPerUsd: null,
        account: { remainCredits: 700, usedCredits: 100, remainBalance: 3.5, usedBalance: 0.5 },
        key: { remainCredits: 125, usedCredits: 25, unlimited: false },
      },
      // Yesterday usage MUST NOT be displayed as today's usage!
      usageToday: { start: '2020-01-01', end: '2020-01-01', count: 3, costUsd: 0.09, credits: 18, models: [] },
      usageDateKey: '2020-01-01',
      fetchedAt: `${todayKey}T00:05:00Z`,
      balanceError: null,
      usageError: null,
      cnyPerCreditRef: 0.035,
    };

    // 1. Settings ModelDisplaySettings: must NOT fall back to stale catalog.toapisCreditsPerUsd=200 (would show 2.2858 积分/秒), and must show 未知 for yesterday usage!
    const viewSettings = render(
      <ModelDisplaySettings
        connection={toapisConn}
        models={catalogWithStale200}
        onModels={vi.fn()}
        onSaved={vi.fn()}
        displayOnly
        toapisAccount={newerAccountWithoutRate}
      />,
    );
    expect(screen.getByText('700 积分')).toBeInTheDocument();
    expect(screen.getByText('125 积分')).toBeInTheDocument();
    expect(screen.queryByText(/2\.2858 积分\/秒/)).not.toBeInTheDocument();
    expect(screen.getByText(/0\.011429 USD\/秒/)).toBeInTheDocument();
    expect(screen.queryByText(/18 积分 · 3 次/)).not.toBeInTheDocument();
    expect(screen.getByText('未知')).toBeInTheDocument();
    viewSettings.unmount();

    // 2. DraftEditor: same-version balance without creditsPerUsd must show 暂无法估算 (NOT old 9.1432 积分 and NOT local CNY snapshot!)
    const viewDraft = render(
      <DraftEditor
        draft={{
          mode: 'video.text',
          prompt: '新余额缺汇率不能退回旧200',
          model: 'MiniMax-H3-Lite',
          parameters: { seconds: 4, resolution: '480P', aspectRatio: '16:9' },
          sourceConnectionId: toapisConn.connectionId,
          inputAssets: [],
          revision: 1,
          updatedAt: '2026-12-30T12:00:00Z',
        }}
        connection={toapisConn}
        models={catalogWithStale200}
        preferredModel="MiniMax-H3-Lite"
        toapisAccount={newerAccountWithoutRate}
        saving={false}
        onChange={vi.fn()}
        onConfigure={vi.fn()}
        onRetry={vi.fn()}
        onReload={vi.fn()}
        onSubmit={vi.fn()}
      />,
    );
    expect(screen.getByText('暂无法估算')).toBeInTheDocument();
    expect(screen.getByText(/尚未获取到账户积分汇率/)).toBeInTheDocument();
    expect(screen.queryByText(/9\.1432/)).not.toBeInTheDocument();
    expect(screen.queryByText(/本地配置快照/)).not.toBeInTheDocument();
    viewDraft.unmount();

    // 3. DraftEditor with unsupportedStructure price (e.g. invalid free_input_image_count: {}): shows 暂无法估算!
    const badPriceCatalog: ConnectionModels = {
      ...catalogWithStale200,
      models: [
        {
          ...catalogWithStale200.models[0],
          dynamicPrices: [
            { chargeType: 'per_second', unit: 'second', priceBasis: 'output_seconds', group: null, unitPrice: '0.011429', inputUnitPrice: null, inputImageUnitPrice: null, freeInputImageCount: null, conditions: { resolution: '480P' }, unsupportedStructure: true },
          ],
          dynamicPricesByKind: {
            video: [
              { chargeType: 'per_second', unit: 'second', priceBasis: 'output_seconds', group: null, unitPrice: '0.011429', inputUnitPrice: null, inputImageUnitPrice: null, freeInputImageCount: null, conditions: { resolution: '480P' }, unsupportedStructure: true },
            ],
            image: null,
          },
        },
      ],
    };
    const goodRateAccount: ToapisAccountSnapshot = {
      ...newerAccountWithoutRate,
      balance: { ...newerAccountWithoutRate.balance!, creditsPerUsd: 200 },
      usageDateKey: todayKey,
      usageToday: { start: todayKey, end: todayKey, count: 1, costUsd: 0.01, credits: 2, models: [] },
    };
    const viewBadPrice = render(
      <DraftEditor
        draft={{
          mode: 'video.text',
          prompt: '非法价格字段拒绝估算',
          model: 'MiniMax-H3-Lite',
          parameters: { seconds: 4, resolution: '480P', aspectRatio: '16:9' },
          sourceConnectionId: toapisConn.connectionId,
          inputAssets: [],
          revision: 1,
          updatedAt: '2026-12-30T12:00:00Z',
        }}
        connection={toapisConn}
        models={badPriceCatalog}
        preferredModel="MiniMax-H3-Lite"
        toapisAccount={goodRateAccount}
        saving={false}
        onChange={vi.fn()}
        onConfigure={vi.fn()}
        onRetry={vi.fn()}
        onReload={vi.fn()}
        onSubmit={vi.fn()}
      />,
    );
    expect(screen.getByText('暂无法估算')).toBeInTheDocument();
    expect(screen.queryByText(/9\.1432/)).not.toBeInTheDocument();
    viewBadPrice.unmount();

    // 4. Real desensitized Lite entries (with non-zero inputUnitPrice + input_video_duration_seconds: 0) quote accurately in Settings & DraftEditor!
    const viewRealLiteSettings = render(
      <ModelDisplaySettings
        connection={toapisConn}
        models={catalogWithStale200}
        onModels={vi.fn()}
        onSaved={vi.fn()}
        displayOnly
        toapisAccount={goodRateAccount}
      />,
    );
    expect(screen.getByText('480P 2.2858 积分/秒 · 768P 3.7142 积分/秒')).toBeInTheDocument();
    viewRealLiteSettings.unmount();

    const viewRealLiteDraft = render(
      <DraftEditor
        draft={{
          mode: 'video.text',
          prompt: '真实Lite非零input_unit_price准确报价',
          model: 'MiniMax-H3-Lite',
          parameters: { seconds: 4, resolution: '480P', aspectRatio: '16:9' },
          sourceConnectionId: toapisConn.connectionId,
          inputAssets: [],
          revision: 1,
          updatedAt: '2026-12-30T12:00:00Z',
        }}
        connection={toapisConn}
        models={catalogWithStale200}
        preferredModel="MiniMax-H3-Lite"
        toapisAccount={goodRateAccount}
        saving={false}
        onChange={vi.fn()}
        onConfigure={vi.fn()}
        onRetry={vi.fn()}
        onReload={vi.fn()}
        onSubmit={vi.fn()}
      />,
    );
    expect(screen.getByText('9.1432 积分 · 约 ¥0.32')).toBeInTheDocument();
    viewRealLiteDraft.unmount();
  });

  it('Multi-protocol ToAPIs (H3-Max, MAGI-2, MAGI-2.5, Muse Video 2): parameter constraints, mode limits, preserved incompatible drafts without image loss, and no H3 static price borrow', () => {
    const allSeven = ['MiniMax-H3', 'MiniMax-H3-Lite', 'MiniMax-H3-Highspeed', 'MiniMax-H3-Max', 'magi-2', 'magi-2.5', 'muse-video-2'];
    const sevenCapabilities: CapabilitySummary[] = allSeven.flatMap(model => {
      const rule = videoRule(model, toapisConn);
      return (rule?.modes || []).map(mode => ({
        capabilityVersionId: `cap-${model}-${mode}`,
        provider: 'toapis',
        baseUrl: toapisConn.baseUrl,
        model,
        mode,
        protocol: 'openai',
        parameters: rule as unknown as Record<string, unknown>,
        evidenceLevel: 'unverified',
        evidenceVersion: toapisRules.version,
        isCurrent: true,
        configurationCurrent: true,
        evidence: { sourceIds: [], applicationVerified: false, configuredProtocol: rule?.profile, submissionEnabled: true },
      }));
    });
    const sevenCatalog: ConnectionModels = {
      ...toapisModels,
      videoRuleVersion: toapisRules.version,
      videoRules: Object.fromEntries(allSeven.map(m => [m, videoRule(m, toapisConn)!])),
      displaySettings: {
        revision: 3,
        imageModels: [],
        videoModels: allSeven,
        defaultImageModel: null,
        defaultVideoModel: 'magi-2',
        pricingGroup: null,
      },
      models: [
        ...allSeven.map(model => ({
          model,
          visibility: 'visible' as const,
          categories: ['video'],
          authorizedCategories: ['video'],
          submissionEnabled: true,
          submissionEnabledByKind: { image: false, video: true },
        })),
        {
          model: 'kling-v2-master',
          visibility: 'visible' as const,
          categories: ['video'],
          authorizedCategories: ['video'],
          submissionEnabled: false,
          submissionEnabledByKind: { image: false, video: false },
        },
      ],
      capabilities: sevenCapabilities,
    };

    const makeRef = (idx: number): AssetSummary => ({
      assetId: `10000000-0000-4000-8000-${String(idx).padStart(12, '0')}`,
      kind: 'image',
      displayName: `ref-${idx}.png`,
      mimeType: 'image/png',
      byteLength: 10240,
      sha256: String(idx).padStart(64, 'a'),
      width: 512,
      height: 512,
      validationState: 'verified',
      availability: 'available',
      previewUrl: `/preview/${idx}.png`,
    });

    // 1. MiniMax-H3-Max: 4s rejected, seed rejected & preserved with explicit remove button, 5s 1080P valid, no static H3 CNY price!
    const h3MaxBadPlan = generationPlan({
      mode: 'video.text', prompt: 'h3 max 4s', model: 'MiniMax-H3-Max',
      parameters: { seconds: 4, resolution: '1080P', aspectRatio: '9:16', seed: 99 },
      sourceConnectionId: toapisConn.connectionId, inputAssets: [], revision: 1, updatedAt: '2026-12-30T12:00:00Z',
    }, toapisConn, sevenCatalog, 'MiniMax-H3-Max');
    expect(h3MaxBadPlan.issues.some(i => i.code === 'video-parameters')).toBe(true);

    const viewH3Max = render(
      <DraftEditor
        draft={{
          mode: 'video.text', prompt: 'h3 max seed preserved', model: 'MiniMax-H3-Max',
          parameters: { seconds: 5, resolution: '1080P', aspectRatio: '9:16', seed: 99 },
          sourceConnectionId: toapisConn.connectionId, inputAssets: [], revision: 1, updatedAt: '2026-12-30T12:00:00Z',
        }}
        connection={toapisConn}
        models={sevenCatalog}
        preferredModel="MiniMax-H3-Max"
        saving={false}
        onChange={vi.fn()}
        onConfigure={vi.fn()}
        onRetry={vi.fn()}
        onReload={vi.fn()}
        onSubmit={vi.fn()}
      />,
    );
    expect(screen.getByRole('button', { name: '移除旧随机种子参数' })).toBeInTheDocument();
    expect(screen.getByText('暂无法估算')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '生成视频' })).toBeDisabled();
    viewH3Max.unmount();

    // 2. magi-2: first_last_frame rejects 720p (only 1080p allowed), 16s 9:16 dual-ref with seed 0 is valid!
    const magi2FlBad = generationPlan({
      mode: 'video.first_last_frame', prompt: 'magi2 fl 720p', model: 'magi-2',
      parameters: { seconds: 5, resolution: '720p', aspectRatio: '16:9' },
      sourceConnectionId: toapisConn.connectionId, inputAssets: [makeRef(1), makeRef(2)], revision: 1, updatedAt: '2026-12-30T12:00:00Z',
    }, toapisConn, sevenCatalog, 'magi-2');
    expect(magi2FlBad.issues.some(i => i.code === 'video-parameters' && i.message.includes('1080p'))).toBe(true);

    const magi2Valid = generationPlan({
      mode: 'video.multi_reference', prompt: 'magi2 16s 9:16', model: 'magi-2',
      parameters: { seconds: 16, resolution: '1080p', aspectRatio: '9:16', seed: 0 },
      sourceConnectionId: toapisConn.connectionId, inputAssets: [makeRef(1), makeRef(2)], revision: 1, updatedAt: '2026-12-30T12:00:00Z',
    }, toapisConn, sevenCatalog, 'magi-2');
    expect(magi2Valid.issues).toEqual([]);

    // 3. magi-2.5: single_reference rejects 21:9, multi_reference allows up to 32 (capped from official 50)
    const magi25BadRatio = generationPlan({
      mode: 'video.single_reference', prompt: 'magi25 21:9', model: 'magi-2.5',
      parameters: { seconds: 6, resolution: '1080p', aspectRatio: '21:9' },
      sourceConnectionId: toapisConn.connectionId, inputAssets: [makeRef(1)], revision: 1, updatedAt: '2026-12-30T12:00:00Z',
    }, toapisConn, sevenCatalog, 'magi-2.5');
    expect(magi25BadRatio.issues.some(i => i.code === 'video-parameters')).toBe(true);

    // 4. muse-video-2: first_last_frame rejects 5:4, multi_reference allows 16s 9:16 & up to 20 refs; switching to H3-Max with 12 images preserves all 12 and blocks excess!
    const museFlBad = generationPlan({
      mode: 'video.first_last_frame', prompt: 'muse fl 5:4', model: 'muse-video-2',
      parameters: { seconds: 10, resolution: '720p', aspectRatio: '5:4' },
      sourceConnectionId: toapisConn.connectionId, inputAssets: [makeRef(1), makeRef(2)], revision: 1, updatedAt: '2026-12-30T12:00:00Z',
    }, toapisConn, sevenCatalog, 'muse-video-2');
    expect(museFlBad.issues.some(i => i.code === 'video-parameters')).toBe(true);

    const twelveRefs = Array.from({ length: 12 }, (_, i) => makeRef(i + 1));
    const muse12Valid = generationPlan({
      mode: 'video.multi_reference', prompt: 'muse 12 refs', model: 'muse-video-2',
      parameters: { seconds: 16, resolution: '720p', aspectRatio: '9:16' },
      sourceConnectionId: toapisConn.connectionId, inputAssets: twelveRefs, revision: 1, updatedAt: '2026-12-30T12:00:00Z',
    }, toapisConn, sevenCatalog, 'muse-video-2');
    expect(muse12Valid.issues).toEqual([]);

    const h3Max12Excess = generationPlan({
      mode: 'video.multi_reference', prompt: 'h3 max 12 refs excess', model: 'MiniMax-H3-Max',
      parameters: { seconds: 5, resolution: '480P', aspectRatio: '9:16' },
      sourceConnectionId: toapisConn.connectionId, inputAssets: twelveRefs, revision: 1, updatedAt: '2026-12-30T12:00:00Z',
    }, toapisConn, sevenCatalog, 'MiniMax-H3-Max');
    expect(h3Max12Excess.issues.some(i => i.code === 'video-reference-limit' && i.message.includes('9'))).toBe(true);

    // 5. Unknown model kling-v2-master stays blocked
    const unknownPlan = generationPlan({
      mode: 'video.text', prompt: 'unknown', model: 'kling-v2-master',
      parameters: { seconds: 5 },
      sourceConnectionId: toapisConn.connectionId, inputAssets: [], revision: 1, updatedAt: '2026-12-30T12:00:00Z',
    }, toapisConn, sevenCatalog, 'kling-v2-master');
    expect(unknownPlan.issues.some(i => i.code === 'capability')).toBe(true);

    // 6. Official prompt length boundaries (H3 7000 raw, MAGI-2 8000 trimmed, MAGI-2.5 15000 trimmed, Muse unspecified) without truncation!
    expect(generationPlan({
      mode: 'video.text', prompt: 'a'.repeat(7000), model: 'MiniMax-H3-Max',
      parameters: { seconds: 5, resolution: '480P', aspectRatio: '16:9' },
      sourceConnectionId: toapisConn.connectionId, inputAssets: [], revision: 1, updatedAt: '2026-12-30T12:00:00Z',
    }, toapisConn, sevenCatalog, 'MiniMax-H3-Max').issues).toEqual([]);
    expect(generationPlan({
      mode: 'video.text', prompt: 'a'.repeat(7001), model: 'MiniMax-H3-Max',
      parameters: { seconds: 5, resolution: '480P', aspectRatio: '16:9' },
      sourceConnectionId: toapisConn.connectionId, inputAssets: [], revision: 1, updatedAt: '2026-12-30T12:00:00Z',
    }, toapisConn, sevenCatalog, 'MiniMax-H3-Max').issues.some(i => i.code === 'prompt-too-long')).toBe(true);
    expect(generationPlan({
      mode: 'video.text', prompt: '  ' + 'b'.repeat(8000) + '  ', model: 'magi-2',
      parameters: { seconds: 5, resolution: '1080p', aspectRatio: '16:9' },
      sourceConnectionId: toapisConn.connectionId, inputAssets: [], revision: 1, updatedAt: '2026-12-30T12:00:00Z',
    }, toapisConn, sevenCatalog, 'magi-2').issues).toEqual([]);
    expect(generationPlan({
      mode: 'video.text', prompt: 'b'.repeat(8001), model: 'magi-2',
      parameters: { seconds: 5, resolution: '1080p', aspectRatio: '16:9' },
      sourceConnectionId: toapisConn.connectionId, inputAssets: [], revision: 1, updatedAt: '2026-12-30T12:00:00Z',
    }, toapisConn, sevenCatalog, 'magi-2').issues.some(i => i.code === 'prompt-too-long')).toBe(true);
    expect(generationPlan({
      mode: 'video.text', prompt: '  ' + 'c'.repeat(15000) + '  ', model: 'magi-2.5',
      parameters: { seconds: 5, resolution: '1080p', aspectRatio: '16:9' },
      sourceConnectionId: toapisConn.connectionId, inputAssets: [], revision: 1, updatedAt: '2026-12-30T12:00:00Z',
    }, toapisConn, sevenCatalog, 'magi-2.5').issues).toEqual([]);
    expect(generationPlan({
      mode: 'video.text', prompt: 'c'.repeat(15001), model: 'magi-2.5',
      parameters: { seconds: 5, resolution: '1080p', aspectRatio: '16:9' },
      sourceConnectionId: toapisConn.connectionId, inputAssets: [], revision: 1, updatedAt: '2026-12-30T12:00:00Z',
    }, toapisConn, sevenCatalog, 'magi-2.5').issues.some(i => i.code === 'prompt-too-long')).toBe(true);
    expect(generationPlan({
      mode: 'video.text', prompt: 'm'.repeat(16000), model: 'muse-video-2',
      parameters: { seconds: 10, resolution: '720p', aspectRatio: '16:9' },
      sourceConnectionId: toapisConn.connectionId, inputAssets: [], revision: 1, updatedAt: '2026-12-30T12:00:00Z',
    }, toapisConn, sevenCatalog, 'muse-video-2').issues).toEqual([]);

    const viewLongPrompt = render(
      <DraftEditor
        draft={{
          mode: 'video.text', prompt: 'b'.repeat(8001), model: 'magi-2',
          parameters: { seconds: 5, resolution: '1080p', aspectRatio: '16:9' },
          sourceConnectionId: toapisConn.connectionId, inputAssets: [], revision: 1, updatedAt: '2026-12-30T12:00:00Z',
        }}
        connection={toapisConn}
        models={sevenCatalog}
        preferredModel="magi-2"
        saving={false}
        onChange={vi.fn()}
        onConfigure={vi.fn()}
        onRetry={vi.fn()}
        onReload={vi.fn()}
        onSubmit={vi.fn()}
      />,
    );
    expect(screen.getByText('8001 / 8000 字（去首尾空白）')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '生成视频' })).toBeDisabled();
    expect((screen.getByLabelText('剧情描述') as HTMLTextAreaElement).value).toHaveLength(8001);
    viewLongPrompt.unmount();
  });
});

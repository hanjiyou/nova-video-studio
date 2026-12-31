import type { SaveConnectionInput, ConnectionVersionInput, ConnectionResult, SavePurposeDefaultsInput, PurposeDefaultsResult, RemoveConnectionInput, RemoveConnectionResult } from '@/lib/connection-client';
export {};
declare global {
  interface Window {
    novaDesktop?: {
      getEditorState?: () => Promise<import('@/lib/openchatcut-client').EditorResult>;
      openEditor?: () => Promise<import('@/lib/openchatcut-client').EditorResult>;
      setEditorViewport?: (viewport: import('@/lib/openchatcut-client').EditorViewport) => Promise<{ok: boolean; code?: string}>;
      hideEditor?: () => Promise<{ok: boolean; code?: string}>;
      onEditorState?: (listener: (state: import('@/lib/openchatcut-client').EditorState) => void) => () => void;
      versions: Readonly<Record<string, string>>;
      features: Readonly<{ agent: boolean; browserAutomation: boolean; serviceWorker: false }>;
      saveConnection: (input: SaveConnectionInput) => Promise<ConnectionResult>;
      clearConnectionCredential: (input: ConnectionVersionInput) => Promise<ConnectionResult>;
      selectConnection: (input: ConnectionVersionInput) => Promise<ConnectionResult>;
      savePurposeDefaults?: (input: SavePurposeDefaultsInput) => Promise<PurposeDefaultsResult>;
      removeConnection?: (input: RemoveConnectionInput) => Promise<RemoveConnectionResult>;
      importReferenceAssets: () => Promise<{ok:boolean;cancelled?:boolean;code?:string;assets?:Array<{assetId:string;kind:string;displayName:string;mimeType:string;byteLength:number;sha256:string;availability:string;previewUrl:string}>}>;
      validateAndSaveConnection: (input: SaveConnectionInput & { operationId: string; expectedOnboardingRevision?: number }) => Promise<ConnectionResult & Partial<import('@/lib/connection-client').ConnectionModels> & { stale?: boolean; cancelled?: boolean; validationState?: string; currentConnection?: import('@/lib/connection-client').ConnectionSummary; errorCode?: string; httpStatus?: number; onboarding?: import('@/lib/workbench-client').Setting<import('@/lib/workbench-client').OnboardingPreferences> }>;
      cancelConnectionValidation: (input: { operationId: string }) => Promise<{ok: boolean; cancelled?: boolean; code?: string}>;
      completeWorkbenchSetup: (input: ConnectionVersionInput & {defaultImageModel: string | null; defaultVideoModel: string | null; expectedOnboardingRevision?: number}) => Promise<ConnectionResult & {onboarding?: import('@/lib/workbench-client').Setting<import('@/lib/workbench-client').OnboardingPreferences>}>;
      checkOutputDirectory: () => Promise<{ok: boolean; displayName?: string; outputDirectoryVersionId?: string; outputRootRef?: string; code?: string}>;
      exportDiagnostics: () => Promise<{ok:boolean;cancelled?:boolean;code?:string;exportedTasks?:number;omittedTasks?:number}>;
      getRuntimeInfo: () => Promise<{ ok: boolean; version?: string; storageMode?: 'system' | 'portable' | 'override'; code?: string }>;
      getUpdateState: () => Promise<import('@/lib/app-update').AppUpdateState>;
      checkForUpdates: () => Promise<import('@/lib/app-update').UpdateResult>;
      downloadUpdate: () => Promise<import('@/lib/app-update').UpdateResult>;
      installUpdate: () => Promise<import('@/lib/app-update').UpdateResult>;
      dismissUpdateNotice: () => Promise<import('@/lib/app-update').UpdateResult>;
      acknowledgeUpdateFlush: (value: {id: string; ok: boolean}) => Promise<import('@/lib/app-update').UpdateResult>;
      onUpdateState: (listener: (value: import('@/lib/app-update').AppUpdateState) => void) => () => void;
      onUpdateFlush: (listener: (value: {id: string}) => void) => () => void;
      chooseOutputDirectory: () => Promise<{ ok: boolean; cancelled?: boolean; selectionId?: string; displayName?: string; outputDirectoryVersionId?: string; outputRootRef?: string; code?: string }>;
      getOutputDirectory: () => Promise<{ ok: boolean; displayName?: string; outputDirectoryVersionId?: string; outputRootRef?: string; code?: string }>;
      saveAssetCopy: (assetId: string, taskId?: string) => Promise<{ ok: boolean; cancelled?: boolean; assetId?: string; code?: string }>;
      revealAsset: (assetId: string) => Promise<{ ok: boolean; assetId?: string; code?: string }>;
    };
  }
}

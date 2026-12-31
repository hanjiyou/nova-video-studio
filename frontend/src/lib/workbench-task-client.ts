import { acceptTask, notifyTaskState } from './workbench-task-state';
import { generateUUID } from './uuid';
export interface AssetSummary {
  assetId: string; kind: 'image' | 'video' | 'audio'; displayName: string; mimeType: string; byteLength: number; sha256: string;
  width?: number | null; height?: number | null; durationSeconds?: number | null;
  availability: 'available' | 'missing' | 'corrupt'; validationState: string; previewUrl: string;
}
/** Local completion is distinct from remote completion and download progress. */
export type WorkbenchTaskState = 'local_queued' | 'submitting' | 'submission_unknown' | 'remote_queued' | 'generating' | 'polling_paused' | 'remote_completed' | 'downloading' | 'download_failed' | 'completed' | 'failed' | 'local_cancelled' | 'remote_cancelled' | 'timed_out';
export type TaskExecutionPhase = 'reference_upload' | 'submitting' | 'receiving' | 'parsing' | 'remote_waiting' | 'downloading' | 'validating' | 'saving';
export interface TransportRouteSnapshot { route: 'cn' | 'com'; revision: number }
export interface DownloadAttemptDto {
  transportRoute?: TransportRouteSnapshot | null;
  id: string; active: boolean; attemptNumber?: number; queuedAt?: string | null; startedAt: string | null; deadlineAt: string | null; timeoutSeconds: number;
  outcome: 'completed' | 'failed' | 'timed_out' | 'cancelled' | null; finishedAt: string | null;
}
export interface TaskErrorDto {
  code: string;
  phase: 'validation' | 'credential' | 'submit' | 'poll' | 'download' | 'storage' | 'media' | TaskExecutionPhase;
  message: string;
  httpStatus?: number;
  retryAction: 'none' | 'edit_input' | 'reauthenticate' | 'reconcile_submission' | 'retry_poll' | 'retry_download';
  transmission: 'not_dispatched' | 'may_have_reached_upstream' | 'response_received' | 'not_applicable';
  localTaskId: string;
  upstreamTaskId?: string;
}
/** Additive execution contract; generation and explicit download-attempt outcomes remain separate. */
export interface TaskExecutionSettings {
  imageConcurrency: number; videoConcurrency: number;
  imageTimeoutSeconds: number; videoTimeoutSeconds: number;
  imageDownloadTimeoutSeconds?: number; videoDownloadTimeoutSeconds?: number;
}
export interface DownloadProgressDto {
  attemptId: string; attemptNumber: number; retryCount: number;
  phase: 'waiting' | 'refreshing' | 'downloading' | 'validating' | 'saving' | 'completed' | 'failed' | 'cancelled';
  fileIndex: number; fileCount: number; transferNumber: number; sourceKind: string | null;
  receivedBytes: number; totalBytes: number | null; bytesPerSecond: number; percent: number | null;
  savedFileCount: number; overallReceivedBytes: number; overallTotalBytes: number | null; reusedBytes: number; completedBytes: number;
  elapsedMs: number; lastByteAt: string | null; startedAt: string | null; deadlineAt: string | null; timeoutSeconds: number; stalled: boolean;
}
export interface TaskBillingDto {
  status: 'pending' | 'settled' | 'refunded';
  credits?: string;
  costUsd?: string;
  usage?: { chargeType?: string; outputSeconds?: number; inputImages?: number; requests?: number; results?: number; billedTokens?: number };
}
export interface DurableTaskFields {
  workName?: string; submittedWorkName?: string; nameRevision?: number;
  clientBusinessId?: string | null;
  billing?: TaskBillingDto | null;
  /** Missing/null means this historical request did not record its route. */
  transportRoute?: TransportRouteSnapshot | null;
  revision?: number; acceptedAttemptId?: string; canRetryDownload?: boolean; recoveryKind?: string; recoveryReason?: string | null;
  lifecycleVersion?: 1 | 2;
  generationOutcome?: 'completed' | 'failed' | 'timed_out' | 'cancelled' | null;
  generationFinishedAt?: string | null;
  downloadProgress?: DownloadProgressDto | null;
  removedFromWorkbench?: boolean;
  mediaKind?: 'image' | 'video' | null;
  localOutcome?: 'completed' | 'failed' | 'timed_out' | 'cancelled' | null;
  remoteOutcome?: 'not_dispatched' | 'unknown' | 'confirmed_result' | 'confirmed_rejected' | 'confirmed_failed' | 'confirmed_cancelled';
  executionAttemptId?: string | null;
  timeoutSeconds?: number | null;
  dispatchStartedAt?: string | null;
  deadlineAt?: string | null;
  localFinishedAt?: string | null;
  phase?: TaskExecutionPhase | null;
  phaseStartedAt?: string | null;
  localTaskId?: string;
  localRequestId?: string;
  connectionVersionId?: string;
  upstreamTaskId?: string | null;
  remoteState?: 'queued' | 'generating' | 'completed' | 'failed' | 'cancelled' | 'unknown' | null;
  rawStatus?: string | null;
  pauseReason?: string | null;
  notBeforeAt?: string | null;
  nextPollAt?: string | null;
  requiresContinue?: boolean;
  generationReserved?: boolean;
  localExecutionActive?: boolean;
  downloadAttempt?: DownloadAttemptDto | null;
  remoteMayContinue?: boolean;
  schedulingNotice?: string | null;
  taskError?: TaskErrorDto | null;
  inputAssets?: AssetSummary[];
  outputAssets?: AssetSummary[];
}
export interface WorkbenchTaskResponse extends DurableTaskFields {
  id: string;
  localTaskId: string;
  status: WorkbenchTaskState;
  mode: string;
  createdAt: string;
  completedAt: string | null;
  expiresAt: null;
  error?: string | null;
}
export type WorkbenchTaskAction = 'cancel' | 'cancel-queued' | 'continue-queued' | 'stop-polling' | 'resume-polling' | 'attach-upstream-id' | 'reconcile-business-id' | 'retry-download';
export class WorkbenchTaskActionError extends Error {
  constructor(public code: string, message: string, public statusCode: number, public notBeforeAt?: string) { super(message); this.name = 'WorkbenchTaskActionError'; }
}
export async function getWorkbenchTask(taskId: string): Promise<WorkbenchTaskResponse> {
  const response = await fetch('/api/nova/tasks/' + encodeURIComponent(taskId), { cache: 'no-store' });
  const result = await response.json();
  if (!response.ok) throw new WorkbenchTaskActionError(result.code || 'TASK_READ_FAILED', result.error || '读取任务失败。', response.status);
  return acceptTask(result as WorkbenchTaskResponse);
}
export async function actOnWorkbenchTask(taskId: string, action: WorkbenchTaskAction, input: { upstreamTaskId: string } | {requestId:string} | Record<string, never> = {}): Promise<WorkbenchTaskResponse> {
  const response = await fetch('/api/nova/tasks/' + encodeURIComponent(taskId) + '/' + action, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(input) });
  const result = await response.json();
  if (!response.ok) throw new WorkbenchTaskActionError(result.code || 'TASK_ACTION_FAILED', result.error || '任务操作失败。', response.status, result.notBeforeAt);
  return {...acceptTask(result.task as WorkbenchTaskResponse),acceptedAttemptId:result.task.acceptedAttemptId};
}

/** Canonical B1 input. The caller persists this intent before sending; failed POSTs are never retried here. */
export interface WorkbenchTaskInput {
  workName?: string;
  groupId?: string; groupName?: string; groupDirectoryVersionId?: string;
  localRequestId: string;
  connectionVersionId: string;
  capabilityVersionId: string;
  mode: 'image.text' | 'image.reference' | 'video.text' | 'video.single_reference' | 'video.dual_reference' | 'video.first_last_frame' | 'video.multi_reference';
  model: string;
  prompt: string;
  parameters: Record<string, string | number | boolean>;
  inputAssets: Array<{ assetId: string; role: 'reference'; position: number }>;
  outputDirectoryVersionId?: string;
  outputRootRef?: string;
}
export async function createWorkbenchTask(input: WorkbenchTaskInput): Promise<string> {
  const response = await fetch('/api/nova/workbench/tasks', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(input) });
  const result = await response.json();
  if (!response.ok) throw new WorkbenchTaskActionError(result.code || 'TASK_CREATE_FAILED', result.error || '创建任务失败。', response.status);
  return result.taskId as string;
}

const downloadRequests=new Map<string,{requestId:string;promise?:Promise<WorkbenchTaskResponse>}>();
export const downloadRequestPending=(id:string)=>Boolean(downloadRequests.get(id)?.promise);
/** An unconfirmed transport response retains its request ID; a definitive response permits a new intent. */
export function retryOriginalDownload(id:string):Promise<WorkbenchTaskResponse> {
 const previous=downloadRequests.get(id);if(previous?.promise)return previous.promise;
 const entry=previous||{requestId:generateUUID()};downloadRequests.set(id,entry);
 const promise=actOnWorkbenchTask(id,'retry-download',{requestId:entry.requestId}).then(task=>{downloadRequests.delete(id);return task;}).catch(error=>{if(error instanceof WorkbenchTaskActionError && error.statusCode<500)downloadRequests.delete(id);throw error;}).finally(()=>{entry.promise=undefined;notifyTaskState();});
 entry.promise=promise;notifyTaskState();return promise;
}

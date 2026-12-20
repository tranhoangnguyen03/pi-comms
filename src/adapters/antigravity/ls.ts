import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { resolveWinSpawnSpec } from './paths.ts';

const execFileAsync = promisify(execFile);

export interface LiveCreds {
  conversationId: string;
  lsAddress: string;
  csrfToken: string;
  agentapiExe?: string;
}

export interface ConversationMetadata {
  title?: string;
  summary?: string;
  titleSource?: 'annotation' | 'summary';
  runState?: string;
}

export function getEnvValue(env: NodeJS.ProcessEnv, name: string): string | undefined {
  if (typeof env[name] === 'string') return env[name];
  const target = name.toUpperCase();
  const match = Object.keys(env).find((key) => key.toUpperCase() === target);
  return match ? env[match] : undefined;
}

export function deleteEnvKeys(env: NodeJS.ProcessEnv, keys: readonly string[]): void {
  const targets = new Set(keys.map((k) => k.toUpperCase()));
  for (const key of Object.keys(env)) {
    if (targets.has(key.toUpperCase())) {
      delete env[key];
    }
  }
}

export function cleanSubprocessEnv(
  baseEnv: NodeJS.ProcessEnv = process.env,
  extra: Record<string, string> = {},
): NodeJS.ProcessEnv {
  const extraUpper = new Set(Object.keys(extra).map((k) => k.toUpperCase()));
  const out: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(baseEnv)) {
    if (value === undefined) continue;
    const upper = key.toUpperCase();
    if (
      extraUpper.has(upper) ||
      upper.startsWith('ANTIGRAVITY_') ||
      upper.startsWith('AGY_') ||
      upper.startsWith('ORCA_')
    ) {
      continue;
    }
    out[key] = value;
  }
  return { ...out, ...extra };
}

export function isIdleRunState(runState?: string): boolean {
  return runState === 'RUN_STATE_IDLE' || runState === 'CASCADE_RUN_STATUS_IDLE';
}

export type ConversationMetadataResult =
  | { status: 'ok'; meta: ConversationMetadata }
  | { status: 'not_found' }
  | { status: 'auth_or_transport_error'; reason: string };

export async function getConversationMetadataResult(creds: LiveCreds): Promise<ConversationMetadataResult> {
  const headers = {
    'Content-Type': 'application/json',
    'Connect-Protocol-Version': '1',
    'x-antigravity-csrf-token': creds.csrfToken,
  };
  let primaryAuthOrTransportError: string | null = null;
  try {
    const res = await fetch(
      `http://${creds.lsAddress}/product.v1.ConversationService/GetConversation`,
      {
        method: 'POST',
        headers,
        body: JSON.stringify({ conversationId: creds.conversationId }),
        signal: AbortSignal.timeout(2000),
      },
    );
    if (res.ok) {
      const data = (await res.json()) as {
        annotations?: { title?: string };
        state?: { summary?: string; runState?: string };
      };
      const title = data.annotations?.title?.trim();
      const summary = data.state?.summary?.trim();
      const runState = data.state?.runState?.trim();
      return {
        status: 'ok',
        meta: {
          ...(title ? { title, titleSource: 'annotation' as const } : {}),
          ...(summary ? { summary } : {}),
          ...(runState ? { runState } : {}),
        },
      };
    }
    if (res.status === 401 || res.status === 403) {
      return { status: 'auth_or_transport_error', reason: `HTTP ${res.status}` };
    }
  } catch (err) {
    return {
      status: 'auth_or_transport_error',
      reason: err instanceof Error ? err.message : String(err),
    };
  }

  try {
    const fallbackRes = await fetch(
      `http://${creds.lsAddress}/exa.language_server_pb.LanguageServerService/GetAllCascadeTrajectories`,
      {
        method: 'POST',
        headers,
        body: JSON.stringify({}),
        signal: AbortSignal.timeout(2000),
      },
    );
    if (fallbackRes.status === 401 || fallbackRes.status === 403) {
      return { status: 'auth_or_transport_error', reason: `HTTP ${fallbackRes.status}` };
    }
    if (!fallbackRes.ok) {
      return primaryAuthOrTransportError
        ? { status: 'auth_or_transport_error', reason: primaryAuthOrTransportError }
        : { status: 'not_found' };
    }
    const data = (await fallbackRes.json()) as {
      trajectorySummaries?: Record<
        string,
        {
          summary?: string;
          status?: string;
          annotations?: { title?: string };
        }
      >;
    };
    const item = data.trajectorySummaries?.[creds.conversationId];
    if (!item) return { status: 'not_found' };
    const annotationTitle = item.annotations?.title?.trim();
    const summary = item.summary?.trim();
    const title = annotationTitle || summary;
    const titleSource: 'annotation' | 'summary' | undefined = annotationTitle
      ? 'annotation'
      : summary
        ? 'summary'
        : undefined;
    const runState = item.status?.trim();
    return {
      status: 'ok',
      meta: {
        ...(title ? { title } : {}),
        ...(summary ? { summary } : {}),
        ...(titleSource ? { titleSource } : {}),
        ...(runState ? { runState } : {}),
      },
    };
  } catch (err) {
    return {
      status: 'auth_or_transport_error',
      reason: err instanceof Error ? err.message : String(err),
    };
  }
}

export async function getConversationMetadata(creds: LiveCreds): Promise<ConversationMetadata | null> {
  const res = await getConversationMetadataResult(creds);
  return res.status === 'ok' ? res.meta : null;
}

export type WaitIdleResult = 'idle' | 'busy' | 'auth_or_transport_error' | 'aborted';

export async function waitUntilConversationIdleResult(
  creds: LiveCreds,
  shouldAbort: () => boolean,
  maxWaitMs = 3500,
): Promise<WaitIdleResult> {
  const deadline = Date.now() + maxWaitMs;
  let consecutiveTransportErrors = 0;
  while (Date.now() < deadline) {
    if (shouldAbort()) return 'aborted';
    const res = await getConversationMetadataResult(creds);
    if (shouldAbort()) return 'aborted';
    if (res.status === 'ok') {
      consecutiveTransportErrors = 0;
      if (isIdleRunState(res.meta.runState)) return 'idle';
    } else if (res.status === 'auth_or_transport_error') {
      consecutiveTransportErrors++;
      if (consecutiveTransportErrors >= 2 || res.reason.startsWith('HTTP 401') || res.reason.startsWith('HTTP 403')) {
        return 'auth_or_transport_error';
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 120));
  }
  return 'busy';
}

export async function waitUntilConversationIdle(
  creds: LiveCreds,
  shouldAbort: () => boolean,
  maxWaitMs = 3500,
): Promise<boolean> {
  const res = await waitUntilConversationIdleResult(creds, shouldAbort, maxWaitMs);
  return res === 'idle';
}

export async function injectAgentMessage(
  creds: LiveCreds,
  title: string,
  content: string,
  agyBin: string,
): Promise<{ stdout: string; stderr: string }> {
  const exe = creds.agentapiExe?.trim() || agyBin;
  if (process.platform === 'win32' && /\.(?:cmd|bat)$/i.test(exe)) {
    throw new Error(
      `UNSAFE_CMD_WRAPPER: Windows .cmd/.bat wrapper "${exe}" cannot safely deliver peer messages; set PI_COMMS_AGY_BIN or ANTIGRAVITY_AGENTAPI_EXE to the native agy.exe executable.`,
    );
  }
  const env = cleanSubprocessEnv(process.env, {
    ANTIGRAVITY_LS_ADDRESS: creds.lsAddress,
    ANTIGRAVITY_CSRF_TOKEN: creds.csrfToken,
    ANTIGRAVITY_CONVERSATION_ID: creds.conversationId,
  });
  const spawnSpec = resolveWinSpawnSpec(exe, [
    'agentapi',
    'send-message',
    `--title=${title}`,
    creds.conversationId,
    content,
  ]);
  return execFileAsync(spawnSpec.command, spawnSpec.args, {
    env,
    timeout: 10_000,
    windowsHide: true,
    ...(spawnSpec.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
  });
}

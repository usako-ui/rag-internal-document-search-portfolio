/**
 * Gemini のモデル選択（共通部品・ひな形）
 *
 * 【なぜこの部品があるか】
 * Gemini は新しいキーで古いモデルが使えなくなる（例：2.5-flash は新規ユーザーに 404）。
 * モデル名を1つに固定すると、そのたびにデモが動かなくなるため、
 * 「候補を上から試し、使えなければ次へ」回す。候補の最後には Google が管理する
 * 別名（-latest）を置き、候補が全部古くなっても新しいモデルへ追従できるようにする。
 *
 * 【決まり（模擬案件 CLAUDE.md 4章・2026-12-14 確定）】
 * - 候補：3.5-flash-lite → flash-lite-latest → flash-latest。プレビュー版は入れない
 * - 400（キー誤り以外）/404/403/429/503/タイムアウトで次の候補へ。503 だけは1秒待ってから次へ
 *   400 を次へ回すのは、モデルによって受け付ける設定が違うため（2026-12-14 確認：
 *   thinkingConfig.thinkingBudget=0 を 3.5-flash-lite が 400 で断った）
 * - 応答が空・JSON で読めない時も次の候補へ（呼び出し側が GeminiCallError('bad_response') を投げる）
 * - 同じ候補ではやり直さない（見る人の待ち時間を延ばさないため）
 * - タイムアウト：lite の2候補は各10秒、最後は20秒。全体で30秒を超えたら打ち切る
 * - 別名は予告なく切り替わるため、呼び出す側は必ず responseSchema を付ける
 *
 * 【APIキーの扱い】
 * この部品はキーを保存しない。エラーには状態コードと種類だけを残し、
 * 元のエラー文（URL やキーが混ざることがある）は画面にもコンソールにも出さない。
 *
 * 使い方は各リポジトリに写す時に変えない。直す時はひな形（_tools/template）を直してから写す。
 */

/** 候補（上から順に試す）。timeoutMs は1回の呼び出しの上限 */
export const GEMINI_MODEL_CANDIDATES: readonly { model: string; timeoutMs: number }[] = [
  { model: 'gemini-3.5-flash-lite', timeoutMs: 10_000 },
  { model: 'gemini-flash-lite-latest', timeoutMs: 10_000 },
  { model: 'gemini-flash-latest', timeoutMs: 20_000 },
];

/** 全体の上限。これを超えたら残りの候補は試さない */
export const GEMINI_TOTAL_TIMEOUT_MS = 30_000;

/** 503（混雑）の後、次の候補へ回る前に待つ時間 */
export const GEMINI_BUSY_WAIT_MS = 1_000;

/** 残り時間がこれより短ければ、次の候補は試さない（すぐ時間切れになるだけのため） */
const MIN_REMAINING_MS = 2_000;

const API_BASE = 'https://generativelanguage.googleapis.com/v1beta';

/** 失敗の種類。画面の案内文はこの種類から決める */
export type GeminiFailureKind =
  | 'invalid_key' // キーが正しくない・利用が許可されていない
  | 'quota' // 利用上限（429）
  | 'busy' // 混雑（503・5xx）
  | 'timeout' // 時間切れ
  | 'model_unavailable' // このキーで使えないモデル（404・403）
  | 'network' // 通信できない
  | 'bad_request' // このモデルが送り方（設定）を受け付けない（キー誤り以外の 400）
  | 'bad_response'; // 応答が空・決めた形（JSON）で読めない。呼び出し側が投げると次の候補へ回る

/** 見る人に出してよい案内文（原因が分かる日本語） */
export const GEMINI_FAILURE_MESSAGES: Record<GeminiFailureKind, string> = {
  invalid_key:
    'APIキーが正しくないか、Gemini API の利用が許可されていません。キーを確かめて、入力し直してください。',
  quota:
    'APIキーの利用上限に達しました。1分ほど待ってから、もう一度お試しください（無料枠には1日の上限もあります）。',
  busy: 'AIが混み合っています。少し時間をおいて、もう一度お試しください。',
  timeout: 'AIが混み合っていて、時間内に答えが返りませんでした。少し時間をおいて、もう一度お試しください。',
  model_unavailable:
    'このAPIキーで使えるAIモデルが見つかりませんでした。時間をおいて試すか、別のキーでお試しください。',
  network: 'Gemini API に接続できませんでした。ネットワークの接続を確かめて、もう一度お試しください。',
  bad_request:
    'AIへの送り方に問題があり、答えを作れませんでした。時間をおいても直らない時は、つくった人にお知らせください。',
  bad_response: 'AIの答えを読み取れませんでした。少し時間をおいて、もう一度お試しください。',
};

/**
 * 部品が投げるエラー。userMessage はそのまま画面に出してよい。
 * 元のエラーは cause にも入れない（キーや URL が混ざることがあるため）
 */
export class GeminiCallError extends Error {
  readonly kind: GeminiFailureKind;
  readonly status: number | null;
  readonly userMessage: string;

  constructor(kind: GeminiFailureKind, status: number | null = null) {
    super(GEMINI_FAILURE_MESSAGES[kind]);
    this.name = 'GeminiCallError';
    this.kind = kind;
    this.status = status;
    this.userMessage = GEMINI_FAILURE_MESSAGES[kind];
  }
}

/**
 * 1回の呼び出し。部品が model と signal を渡す。
 * SDK を使う案件は config.abortSignal に signal を渡す。fetch の案件は fetchGenerateContent を使う
 */
export type GeminiCallOnce<T> = (model: string, signal: AbortSignal) => Promise<T>;

export type GeminiFallbackOptions = {
  /** このキーで一覧に載っているモデル名（"models/" なし）。null なら絞らない */
  availableModels?: ReadonlySet<string> | null;
  /** テスト用：待ち時間と時計を差し替える */
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  candidates?: readonly { model: string; timeoutMs: number }[];
  totalTimeoutMs?: number;
};

export type GeminiFallbackResult<T> = { result: T; model: string };

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** エラーから状態コードを取り出す（SDK の ApiError も fetch 用の GeminiHttpError も status を持つ） */
function statusOf(error: unknown): number | null {
  if (typeof error === 'object' && error !== null && 'status' in error) {
    const status = (error as { status?: unknown }).status;
    if (typeof status === 'number') return status;
  }
  return null;
}

/** 判定に使う文字列（エラー文＋理由の名前）。判定だけに使い、画面には出さない */
function errorText(error: unknown): string {
  return (
    (error instanceof Error ? error.message : '') +
    (typeof error === 'object' && error !== null && 'reason' in error
      ? String((error as { reason?: unknown }).reason)
      : '')
  );
}

/** 400 のうち、キーが正しくないものを見分ける（Google の返す理由の名前で判定） */
function looksLikeInvalidKey(error: unknown): boolean {
  return /API_KEY_INVALID|API key not valid|API key expired/i.test(errorText(error));
}

/** 400 のうち、地域や無料枠でモデルが使えないものを見分ける */
function looksLikeFailedPrecondition(error: unknown): boolean {
  return /FAILED_PRECONDITION/.test(errorText(error));
}

/** 1回の失敗を種類に分ける */
export function classifyGeminiError(error: unknown, timedOut: boolean): GeminiFailureKind {
  if (timedOut) return 'timeout';
  const status = statusOf(error);
  if (status === 400) {
    if (looksLikeInvalidKey(error)) return 'invalid_key';
    // 地域や無料枠でそのモデルが使えない時も 400（FAILED_PRECONDITION）が返る。送り方の問題ではない
    if (looksLikeFailedPrecondition(error)) return 'model_unavailable';
    return 'bad_request';
  }
  if (status === 401) return 'invalid_key';
  if (status === 403 || status === 404) return 'model_unavailable';
  if (status === 429) return 'quota';
  if (status !== null && status >= 500) return 'busy';
  if (status === null && (error instanceof TypeError || /fetch|network/i.test(String(error)))) return 'network';
  return 'busy';
}

/** 次の候補へ回っても直らない失敗（すぐ止める）。キーが違えば、どのモデルでも同じ結果になる */
const STOP_KINDS: readonly GeminiFailureKind[] = ['invalid_key'];

/**
 * 全部失敗した時に出す種類を決める。
 * 原因が見る人の側で直せるもの（キー・通信・上限）を、混雑より先に伝える
 */
function pickFinalKind(kinds: GeminiFailureKind[], statuses: (number | null)[]): GeminiFailureKind {
  if (kinds.length === 0) return 'timeout';
  // 403 だけで全部失敗した時は、モデルではなくキーの権限の問題と見る
  if (statuses.every((s) => s === 403)) return 'invalid_key';
  if (kinds.every((k) => k === 'network')) return 'network';
  // 送り方の問題（bad_request）は待っても直らないため、混雑・時間切れより先に伝える
  for (const kind of ['quota', 'bad_request', 'bad_response', 'busy', 'timeout'] as const) {
    if (kinds.includes(kind)) return kind;
  }
  return 'model_unavailable';
}

/**
 * 候補を上から試し、最初に成功した結果を返す。全部失敗したら GeminiCallError を投げる
 */
export async function callGeminiWithFallback<T>(
  callOnce: GeminiCallOnce<T>,
  options: GeminiFallbackOptions = {},
): Promise<GeminiFallbackResult<T>> {
  const sleep = options.sleep ?? defaultSleep;
  const now = options.now ?? Date.now;
  const all = options.candidates ?? GEMINI_MODEL_CANDIDATES;
  const totalTimeoutMs = options.totalTimeoutMs ?? GEMINI_TOTAL_TIMEOUT_MS;

  // 一覧で絞る。絞った結果が空なら、一覧が当てにならないとみて全部試す
  const listed = options.availableModels
    ? all.filter((c) => options.availableModels?.has(c.model))
    : all;
  const candidates = listed.length > 0 ? listed : all;

  const deadline = now() + totalTimeoutMs;
  const kinds: GeminiFailureKind[] = [];
  const statuses: (number | null)[] = [];

  for (let i = 0; i < candidates.length; i++) {
    const remaining = deadline - now();
    if (remaining < MIN_REMAINING_MS) break;

    const { model, timeoutMs } = candidates[i];
    const limit = Math.min(timeoutMs, remaining);
    const controller = new AbortController();
    let timedOut = false;
    let timer: ReturnType<typeof setTimeout> | undefined;

    try {
      // signal を見ない呼び出し方でも先へ進めるよう、時間切れの Promise と競わせる
      const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          timedOut = true;
          controller.abort();
          reject(new Error('timeout'));
        }, limit);
      });
      const result = await Promise.race([callOnce(model, controller.signal), timeout]);
      return { result, model };
    } catch (error) {
      if (error instanceof GeminiCallError && !timedOut && error.kind !== 'bad_response') {
        // 呼び出し側が種類を決めて投げた場合はそのまま止める（bad_response だけは次の候補へ）
        throw error;
      }
      // 応答が空・JSON で読めない時は次の候補へ（別名の切り替わり先が形を崩すことがあるため）
      const kind =
        error instanceof GeminiCallError && error.kind === 'bad_response'
          ? 'bad_response'
          : classifyGeminiError(error, timedOut);
      if (STOP_KINDS.includes(kind)) throw new GeminiCallError(kind, statusOf(error));
      kinds.push(kind);
      statuses.push(statusOf(error));
      const isLast = i === candidates.length - 1;
      if (kind === 'busy' && !isLast) await sleep(GEMINI_BUSY_WAIT_MS);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  const finalKind = pickFinalKind(kinds, statuses);
  throw new GeminiCallError(finalKind, statuses.length > 0 ? statuses[statuses.length - 1] : null);
}

/** fetch で呼ぶ案件用：失敗を状態コードと理由の名前だけにしたエラー */
export class GeminiHttpError extends Error {
  readonly status: number;
  readonly reason: string;

  constructor(status: number, reason: string) {
    super(`Gemini HTTP ${status}`);
    this.name = 'GeminiHttpError';
    this.status = status;
    this.reason = reason;
  }
}

/** Google のエラー本文から、理由の名前（API_KEY_INVALID など）だけを取り出す */
async function readReason(res: Response): Promise<string> {
  try {
    const body = (await res.json()) as {
      error?: { status?: string; details?: { reason?: string }[] };
    };
    const reasons = (body.error?.details ?? []).map((d) => d.reason ?? '').filter(Boolean);
    return [body.error?.status ?? '', ...reasons].join(' ');
  } catch {
    return '';
  }
}

/**
 * fetch で generateContent を1回呼ぶ。キーはヘッダー x-goog-api-key で送る（URL に入れない）
 * body は generateContent に渡す JSON（contents・generationConfig など）
 */
export async function fetchGenerateContent(
  apiKey: string,
  model: string,
  body: unknown,
  signal: AbortSignal,
): Promise<unknown> {
  const res = await fetch(`${API_BASE}/models/${model}:generateContent`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-goog-api-key': apiKey },
    body: JSON.stringify(body),
    signal,
  });
  if (!res.ok) throw new GeminiHttpError(res.status, await readReason(res));
  return res.json();
}

/** 一覧の取得の上限。止まったまま答えの呼び出しへ進めなくなるのを防ぐ */
const LIST_TIMEOUT_MS = 5_000;

/**
 * このキーで一覧に載っているモデル名を取る（"models/" を外した名前）。
 * 取れなければ null（絞らずに全部試す）。結果は呼び出し側が画面を開いている間だけ覚える。
 * null は覚えない（一時的な失敗のことがあるため、次の質問で取り直す）
 */
export async function fetchAvailableModels(
  apiKey: string,
  signal: AbortSignal = AbortSignal.timeout(LIST_TIMEOUT_MS),
): Promise<Set<string> | null> {
  try {
    const names = new Set<string>();
    let pageToken = '';
    do {
      const query = `pageSize=1000${pageToken ? `&pageToken=${encodeURIComponent(pageToken)}` : ''}`;
      const res = await fetch(`${API_BASE}/models?${query}`, {
        headers: { 'x-goog-api-key': apiKey },
        signal,
      });
      if (!res.ok) return null;
      const body = (await res.json()) as {
        models?: { name?: string; supportedGenerationMethods?: string[] }[];
        nextPageToken?: string;
      };
      for (const m of body.models ?? []) {
        if (m.name && m.supportedGenerationMethods?.includes('generateContent')) {
          names.add(m.name.replace(/^models\//, ''));
        }
      }
      pageToken = body.nextPageToken ?? '';
    } while (pageToken);
    return names;
  } catch {
    return null;
  }
}

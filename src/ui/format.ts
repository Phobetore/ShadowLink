// src/ui/format.ts
// How ShadowLink says a size, and how it says what has not arrived.
//
// Bytes live here because three surfaces have to say the same number the same way
// (the first-sync modal, the status bar's tooltip and the download button inside a
// note), and a share that is "3.1 GB" in one place and "3174 MB" in another reads
// as two different facts about the same vault.
//
// The whole status bar lives here because its wording is load-bearing rather than
// cosmetic, and `main.ts` imports `obsidian`, so a sentence built there is one no
// test can import. That includes the transport's own sentence: when the
// multiplexed connection delivers nothing while the server answers, the bar has to
// say so and name the setting that fixes it, and every clause of it has to be
// measured rather than inferred. See `unservedLine` and `COMPATIBILITY_LINE`.
//
// No `obsidian` import: the status bar's copy of this runs in `main.ts`, the
// button's copy runs inside a markdown post-processor, and neither should have to
// reach into the modal module to get it. `ParkReason` arrives as a type import, so
// nothing of the publish queue is pulled in at runtime.

import type { ParkReason } from '../sync/PublishQueue.ts';
import { MUX_MAX_FRAME_BYTES } from '../tree/constants.ts';

/**
 * A size with one significant decimal where that helps and none where it does
 * not, and never a bare `0` for a file that exists.
 *
 * "0 KB" beside a filename reads as "this file is empty", which for a 300-byte
 * attachment is a different claim from the true one, so anything non-zero
 * rounds up to at least 1 KB.
 */
export function formatBytes(bytes: number): string {
  if (bytes <= 0) return '0 KB';
  const mb = bytes / (1024 * 1024);
  if (mb >= 1024) return `${(mb / 1024).toFixed(1)} GB`;
  if (mb >= 10) return `${Math.round(mb)} MB`;
  if (mb >= 0.1) return `${mb.toFixed(1)} MB`;
  return `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

export interface StatusLine {
  text: string;
  tooltip: string;
}

/** One attachment the status line has to be able to name. */
export interface NamedAttachment {
  path: string;
  bytes: number;
}

/** Longest sample the tooltip lists before it starts counting instead. */
const MAX_NAMED = 3;

/**
 * Everything the status bar depends on, as data.
 *
 * `synced` is a thunk rather than a value because building it walks three
 * attachment buckets, and only the last branch of `statusLine` looks at it, so
 * it is not paid for on every poll.
 */
export interface BarState {
  /** Why the plugin has stopped writing, or null. Outranks everything. */
  paused: string | null;
  /** Has the workspace been joined? */
  ready: boolean;
  /** See `linkOffline`. */
  offline: boolean;
  /** The sentence for attachments that keep failing to transfer, or null. */
  attachmentFailure: string | null;
  /** A reconcile pass is running or scheduled. */
  busy: boolean;
  /** Entries the queue will act on by itself. Never the parked ones. */
  pending: number;
  /** Entries refused over the state of the user's own file. */
  parked: ReadonlyArray<{ reason: ParkReason }>;
  /** What the bar says once a pass has finished and nothing is pending. */
  synced: () => StatusLine;
  /**
   * Everything the multiplexed route's sentence is computed from, read fresh.
   *
   * Four current facts, never a stored conclusion: see `MuxRouteFacts`.
   */
  route: MuxRouteFacts;
  /** Which connection is actually carrying the tree, and which one was asked for. */
  compatibility: BarCompatibility;
  /** Notes the link will not send because they are over the server's limit; null is the tree. */
  tooLarge: ReadonlyArray<string | null>;
}

/** Longer than one reconnect, so a socket that is replaced at once never reaches the bar. */
export const OFFLINE_AFTER_MS = 3_000;

/** Has the link been down long enough to say so? `downSince` is null while it is up. */
export function linkOffline(downSince: number | null, now: number): boolean {
  return downSince !== null && now - downSince >= OFFLINE_AFTER_MS;
}

const OFFLINE_LINE = 'ShadowLink has lost the connection to your server and keeps trying to '
  + 'reconnect. Nothing is being shared until it is back.';

/**
 * The four things the multiplexed route's sentence is true of, all of them read
 * at the moment the bar renders.
 *
 * Inputs rather than a conclusion the link holds: a statement recomputed from
 * current facts cannot outlive its evidence, because there is nothing remembered
 * to go stale. Retraction is not a mechanism here; it is what happens when one of
 * these four values changes. A stored conclusion needs the link to still be
 * talking to be taken back, and a dark link says nothing.
 */
export interface MuxRouteFacts {
  /**
   * Is a probe on the per-room route answering right now?
   *
   * `LegacyTreeTransport`'s `RouteWitness`: a live provider exists and its
   * `synced` is true this instant. y-websocket clears `synced` on close, so a
   * killed server, a dropped association or a firewall DROP make this false by
   * themselves.
   */
  serverAnswersElsewhere: boolean;
  /** Frames the multiplexed route has delivered, this session. A count, not a claim. */
  framesIn: number;
  /** Frames written into it. Zero when no socket ever opened. */
  framesOut: number;
  /**
   * Has the link been condemned?
   *
   * The one thing that is remembered, because it is a fact about a message rather
   * than a belief about a route: a server that predates the mux wrote `[0,0,1,0]`,
   * or the path refused a run of dials while the probe was answering. Positive
   * evidence keeps; an absence does not.
   */
  condemned: boolean;
}

/**
 * Is the multiplexed route measurably delivering nothing while the server answers?
 *
 * Three live reads and no memory. `framesIn === 0` is "this route has never
 * delivered anything" said as a count rather than as a latch; `condemned` retires
 * the sentence once the fallback owns the tree, because "nothing is syncing while
 * that is true" would then be false and the fallback's own line is the one that
 * belongs on the bar.
 */
export function routeUnserved(facts: MuxRouteFacts): boolean {
  return facts.serverAnswersElsewhere && facts.framesIn === 0 && !facts.condemned;
}

/**
 * The compatibility connection, told apart from the setting that asks for it.
 *
 * The setting is an intention. The transport is chosen once, when the runtime is
 * built, so between throwing the setting and reloading the plugin the two
 * disagree, and a bar that reported the setting would be false in both
 * directions: telling the user to turn on a setting it also says is in force, or
 * dropping the only sentence that discloses the cost while it is still being paid.
 *
 * So all three facts travel, and each line below is true of exactly one of the
 * four states they make.
 */
export interface BarCompatibility {
  /** The per-note transport is what is carrying the tree right now. */
  active: boolean;
  /** What the setting says right now. An intention until the plugin reloads. */
  requested: boolean;
  /** What the setting said when the transport was built. */
  chosen: boolean;
}

/**
 * What the bar says while the multiplexed connection is delivering nothing.
 *
 * Every clause is something measured, and nothing else is here. The server
 * answering is the bridge's probe having synced on the per-room route; the counts
 * are the link's own; "nothing is syncing" is the tree being unsynced on the
 * transport that is carrying it. There is deliberately no claim about the server's
 * version, its age or the cause: inferring one from how long an answer took tells
 * somebody their current server is old.
 *
 * The last line is a conditional naming a lever, not a diagnosis. A self-hoster
 * knows whether their deployment carries that route; this client does not, and
 * saying so is what makes the toggle findable at the moment it is wanted.
 *
 * Zero gets its own clause. The two deployments that reach this state differ: one
 * upgrades the socket and swallows every frame, the other never answers the
 * upgrade at all, and for the second `framesOut` is zero because no socket ever
 * opened, where "0 message(s) have gone out on it and none have come back" is true
 * and reads as a bug in the sentence. A probe answering beside a `/_mux` that never
 * opens reaches exactly that shape.
 */
export function unservedLine(framesOut: number): string {
  const evidence = framesOut > 0
    ? `${framesOut} message(s) have gone out on it and none have come back. `
    : 'it has not carried a single message, in either direction. ';
  return 'ShadowLink can reach your server, but nothing is coming back on its multiplexed '
    + `connection: ${evidence}`
    + 'Nothing is syncing while that is true.\n'
    + 'If your server, or something in front of it, does not carry that connection, turn on '
    + '"Use the compatibility connection" in ShadowLink\'s settings.';
}

/**
 * The line appended whenever the compatibility connection is in force.
 *
 * A lever the user cannot see the effect of is a lever they will forget they
 * pulled, and this one costs continuous sync of unopened notes. It appears on
 * every state, including "synced", for that reason, and it names the way back.
 */
export const COMPATIBILITY_LINE =
  'ShadowLink is using the compatibility connection because "Use the compatibility '
  + 'connection" is on in its settings. Notes you have not opened will stay out of date '
  + 'until you open them. Turn it off, then reload the plugin, to go back.';

/**
 * The lever has been thrown and has not taken effect yet.
 *
 * The most important of the four, because it is the only one anybody reads while
 * acting. The status bar's own sentence sends a stuck user to this setting, and the
 * transport is chosen once, when the plugin loads, so between the toggle and the
 * reload the vault is in exactly the state the user thinks they have just left.
 */
export const COMPATIBILITY_PENDING_LINE =
  'ShadowLink is still using the multiplexed connection: "Use the compatibility '
  + 'connection" was turned on after this session started, and the connection is chosen '
  + 'once, when the plugin loads. Reload the plugin to apply it.';

/**
 * The lever was on when the session started and has since been turned off.
 *
 * The dangerous half. The cost (unopened notes going stale) is still being paid,
 * and the setting now says the opposite, so the disclosure cannot come from the
 * setting.
 */
export const COMPATIBILITY_STALE_LINE =
  'ShadowLink is still using the compatibility connection: "Use the compatibility '
  + 'connection" was turned off after this session started, and the connection is chosen '
  + 'once, when the plugin loads. Notes you have not opened will stay out of date until '
  + 'you open them. Reload the plugin to go back to the multiplexed one.';

/**
 * The plugin fell back on its own, and the setting was never involved.
 *
 * The session pays the same cost as when the user throws the lever, so it gets the
 * same disclosure; the bar reads the transport, not the setting. It names no cause,
 * because the verdict that produced it already named one in its own Notice, and
 * this line outlives that Notice.
 */
export const COMPATIBILITY_FALLBACK_LINE =
  'ShadowLink is using the compatibility connection for this session, because the '
  + 'multiplexed one could not be used. Notes you have not opened will stay out of date '
  + 'until you open them.';

/**
 * Which of the four sentences, if any, belongs under whatever the bar says.
 *
 * What is in force is what the user is living with, so it is decided first; the
 * setting only picks which of the two in-force sentences applies and, when nothing
 * is in force, whether there is a pending one to report.
 */
export function compatibilityLine(state: BarCompatibility): string | null {
  if (state.active) {
    if (state.requested) return COMPATIBILITY_LINE;
    return state.chosen ? COMPATIBILITY_STALE_LINE : COMPATIBILITY_FALLBACK_LINE;
  }
  return state.requested ? COMPATIBILITY_PENDING_LINE : null;
}

/** A note by its share-relative path, or the tree when `label` is null. */
function nameOf(label: string | null): string {
  return label === null ? 'the list of shared files' : `"${label}"`;
}

/** What the user is told, once, when a note is over the server's limit. */
export function tooLargeNotice(label: string | null): string {
  return `ShadowLink cannot sync ${nameOf(label)}: it is over the server's `
    + `${formatBytes(MUX_MAX_FRAME_BYTES)} limit. The rest of the vault keeps syncing.`;
}

/** The tooltip line for the notes the link is refusing now, or null when there are none. */
export function tooLargeLine(labels: ReadonlyArray<string | null>): string | null {
  if (labels.length === 0) return null;
  const limit = formatBytes(MUX_MAX_FRAME_BYTES);
  if (labels.length === 1) {
    return `${nameOf(labels[0])} is not syncing: it is over the server's ${limit} limit.`;
  }
  const named = labels.slice(0, MAX_NAMED).map(nameOf).join(', ');
  const more = labels.length > MAX_NAMED ? ` and ${labels.length - MAX_NAMED} more` : '';
  return `${named}${more} are not syncing: each is over the server's ${limit} limit.`;
}

/**
 * What the status bar should say right now.
 *
 * Seven states in order, and the order is the design: a transport that is
 * measurably delivering nothing says the specific thing first; a share that has
 * stopped writing says so next; one that has not joined yet is not "synced"; a lost
 * connection and attachments that keep failing are said ahead of any work they are
 * holding up; work owed is named as a count; and only then does the synced wording
 * get a say. The compatibility line, and the line naming notes over the server's
 * limit, are appended to whichever of the seven wins, because they are true of all
 * of them.
 *
 * `routeUnserved` outranks `paused`, and that is not cosmetic. In that state the
 * pause reads "ShadowLink could not reach the workspace", which is the one thing
 * measurement has ruled out: the server is answering the probe, as of this render.
 * The user's actual complaint is "nothing is syncing", and that sentence is
 * available without inferring anything.
 *
 * The ordering is only safe because the claim is computed where it is rendered, so
 * it ends when its evidence does. That is not instantly: `provider.synced` goes
 * false when y-websocket notices, which on a route dropped mid-flow with no FIN and
 * no RST is `messageReconnectTimeout` (30 s before it closes an unfed socket) plus
 * the close-handshake timeout (another 30 s before `onclose` fires), about 60 s in
 * all. What matters is that it is a bound, not a retraction that a dark path can
 * leave incomplete.
 *
 * `pending` excludes parked entries. An empty note and a `.md` file that is not
 * text are refused over the state of the user's own file, no amount of waiting
 * changes either, and counting them would pin this bar on "syncing…" for the
 * lifetime of a vault. They reach the tooltip instead: a bare "synced" beside a
 * note that is not being shared is false in the direction that stops the user
 * looking.
 */
export function statusLine(state: BarState): StatusLine {
  const line = barState(state);
  const extra = [tooLargeLine(state.tooLarge), compatibilityLine(state.compatibility)]
    .filter((l): l is string => l !== null);
  if (extra.length === 0) return line;
  return { text: line.text, tooltip: [line.tooltip, ...extra].join('\n') };
}

function barState(state: BarState): StatusLine {
  if (routeUnserved(state.route)) {
    return {
      text: 'ShadowLink: not syncing',
      tooltip: unservedLine(state.route.framesOut),
    };
  }
  if (state.paused !== null) return { text: 'ShadowLink: paused', tooltip: state.paused };
  if (!state.ready) {
    return { text: 'ShadowLink: starting…', tooltip: 'ShadowLink is joining the workspace.' };
  }
  if (state.offline) {
    return {
      text: 'ShadowLink: offline',
      tooltip: state.pending > 0
        ? `${OFFLINE_LINE}\n${state.pending} file(s) waiting to upload`
        : OFFLINE_LINE,
    };
  }
  if (state.attachmentFailure !== null) {
    return { text: 'ShadowLink: attachments failing', tooltip: state.attachmentFailure };
  }
  if (state.busy || state.pending > 0) {
    return {
      text: 'ShadowLink: syncing…',
      tooltip: state.pending > 0
        ? `${state.pending} file(s) waiting to upload`
        : 'Reconciling the vault',
    };
  }
  const synced = state.synced();
  if (state.parked.length === 0) return synced;
  return { text: synced.text, tooltip: `${synced.tooltip}\n${parkedLine(state.parked)}` };
}

/**
 * The tooltip line for entries the publish queue parked.
 *
 * One line per reason, never a merged count, because the four ask the user for
 * different things: one ends when they type, one when something writes bytes
 * into a file, one when they rename it, one when the file turns up on this
 * device at all. "4 files are not being shared" would tell them to do none of
 * it, and "waiting to upload" would be false for all four.
 *
 * An empty attachment gets its own sentence rather than the note's. "It will be
 * shared as soon as you type" is an instruction, and typing is not what puts
 * bytes in a `.png`.
 *
 * `'unbound'` is a file this device has no copy of, so every other sentence here
 * asks for something that cannot be done. It is the only line that asks for
 * nothing, and the only one that promises nothing either: `PublishQueue.parked()`
 * reports any parked entry with no materialized path as `'unbound'`, whatever
 * parked it, so for an empty attachment or a `.md` that is not text the file
 * coming back re-parks the entry under its own reason and shares nothing.
 */
export function parkedLine(parked: ReadonlyArray<{ reason: ParkReason }>): string {
  const count = (reason: ParkReason): number => parked.filter((p) => p.reason === reason).length;
  const empty = count('empty');
  const emptyBlob = count('empty-attachment');
  const notText = count('not-text');
  const unbound = count('unbound');
  const lines: string[] = [];
  if (empty > 0) {
    lines.push(
      `${empty} ${empty === 1 ? 'note is' : 'notes are'} empty and ${empty === 1 ? 'has' : 'have'} `
      + `not been shared yet — ${empty === 1 ? 'it' : 'they'} will be shared as soon as you type.`,
    );
  }
  if (emptyBlob > 0) {
    lines.push(
      `${emptyBlob} ${emptyBlob === 1 ? 'attachment is' : 'attachments are'} empty and `
      + `${emptyBlob === 1 ? 'has' : 'have'} not been shared yet — `
      + `${emptyBlob === 1 ? 'it' : 'they'} will be shared once `
      + `${emptyBlob === 1 ? 'the file has' : 'the files have'} something in `
      + `${emptyBlob === 1 ? 'it' : 'them'}.`,
    );
  }
  if (notText > 0) {
    lines.push(
      `${notText} ${notText === 1 ? 'file is' : 'files are'} named .md but `
      + `${notText === 1 ? 'is' : 'are'} not text — rename `
      + `${notText === 1 ? 'it' : 'them'} to share ${notText === 1 ? 'it' : 'them'}.`,
    );
  }
  if (unbound > 0) {
    lines.push(
      `${unbound} ${unbound === 1 ? 'file in the share is' : 'files in the share are'} not on `
      + `this device — nothing is being shared for `
      + `${unbound === 1 ? 'it' : 'them'} from here.`,
    );
  }
  return lines.join('\n');
}

/**
 * What the status bar says once a pass has finished and nothing is pending.
 *
 * The tree can agree on every peer that a path holds hash H while exactly one peer
 * holds the bytes, so "synced", said while twelve attachments were deliberately not
 * downloaded, is not shorthand. It is false, and false in the direction that stops
 * the user looking for a file that is genuinely not there.
 *
 * The count goes in the visible text and the byte total in the tooltip, because
 * the count is what makes somebody hover and the total is what makes the decision.
 *
 * Three buckets, never one: deferred by the download policy, refused by this
 * device's memory cap, and no longer held by the store. Only the first has a remedy
 * on this device, so only the first names the download command. An oversized file
 * is refused by the cap before an approval is even consulted, and an unavailable one
 * is bytes the store has answered 404 for; a Download button offered for either is
 * a button that can only fail.
 *
 * @param tooLarge  refused by this device's memory cap on the way in. Not the
 *                  local-file cases: a file this device cannot re-hash is on disk
 *                  and complete, and reporting it here would tell the user a
 *                  downloaded attachment is missing.
 * @param unavailable  bytes the workspace store no longer holds.
 * @param memoryCapBytes  the cap `tooLarge` was measured against, so the line can
 *                  name the file, its size and the cap.
 * @param uncheckable  local files this device cannot hash. Tooltip only, and
 *                  deliberately absent from the visible count: the count is already
 *                  three segments long and this bucket is rarer than all three. It
 *                  is also the one bucket where nothing is missing, so a count would
 *                  overstate it.
 */
export function syncedStatus(
  shareRoot: string,
  deferred: readonly { bytes: number }[],
  tooLarge: readonly NamedAttachment[] = [],
  unavailable: readonly NamedAttachment[] = [],
  memoryCapBytes?: number,
  uncheckable: readonly NamedAttachment[] = [],
): StatusLine {
  if (deferred.length === 0 && tooLarge.length === 0
      && unavailable.length === 0 && uncheckable.length === 0) {
    return { text: 'ShadowLink: synced', tooltip: `Sharing ${shareRoot}` };
  }

  const counts: string[] = [];
  const lines: string[] = [];

  if (deferred.length > 0) {
    const bytes = deferred.reduce((sum, d) => sum + d.bytes, 0);
    counts.push(`${deferred.length} attachment(s) available`);
    lines.push(
      `${deferred.length} attachment(s) not downloaded (${formatBytes(bytes)}). `
      + 'Run "ShadowLink: Download attachments" to choose which to fetch.',
    );
  }
  if (tooLarge.length > 0) counts.push(`${tooLarge.length} too large for this device`);
  if (unavailable.length > 0) counts.push(`${unavailable.length} unavailable`);
  lines.push(...unfetchableLines(shareRoot, tooLarge, unavailable, memoryCapBytes));
  const local = uncheckableLine(shareRoot, uncheckable, memoryCapBytes);
  if (local !== null) lines.push(local);

  // No count segment for `uncheckable`, so a share where it is the only thing
  // outstanding reads as plainly synced, which it is: nothing is missing there.
  const text = counts.length === 0
    ? 'ShadowLink: synced'
    : `ShadowLink: synced · ${counts.join(' · ')}`;
  return { text, tooltip: lines.join('\n') };
}

/**
 * What a download command answers when it has nothing left to fetch.
 *
 * "Every attachment here is already downloaded" is only true when nothing is
 * outstanding. Said while an oversized or unavailable attachment is missing, it is
 * the same falsehood a bare "synced" would be, made worse by where it appears: the
 * first-sync modal sends the user to this exact command, so the two surfaces would
 * contradict each other.
 *
 * Neither remaining bucket can be fetched by pressing anything (`fetchVerdict`
 * tests the memory cap before it consults an approval, and an unavailable object
 * is one the store has answered 404 for), so this says what is true and stops.
 *
 * @param where  the scope the caller searched, as a phrase: "this note",
 *               "this workspace". It is the caller's, because only the caller
 *               knows which of the two it just looked through.
 */
export function nothingToDownload(
  shareRoot: string,
  where: string,
  tooLarge: readonly NamedAttachment[],
  unavailable: readonly NamedAttachment[],
  memoryCapBytes?: number,
  uncheckable: readonly NamedAttachment[] = [],
): string {
  const lines = unfetchableLines(shareRoot, tooLarge, unavailable, memoryCapBytes);
  // Kept apart from the lines above, which say "this version is not on this disk"
  // and so turn the answer into "nothing here can be downloaded". This one is a
  // file that is here: "already downloaded" stays true, and the consequence the
  // user cannot otherwise learn is appended to it rather than contradicting it.
  const local = uncheckableLine(shareRoot, uncheckable, memoryCapBytes);
  if (lines.length === 0) {
    const head = `ShadowLink: every attachment in ${where} is already downloaded.`;
    return local === null ? head : `${head} ${local}`;
  }
  if (local !== null) lines.push(local);
  return `ShadowLink: nothing in ${where} can be downloaded here. ${lines.join(' ')}`;
}

/**
 * The two buckets nothing on this device can act on, as sentences.
 *
 * Shared by the status bar's tooltip and by the download commands' answer so the
 * two cannot drift: a user who hovers the status bar and then runs the command is
 * asking the same question twice, and two different answers are how a feature
 * stops being believed.
 */
function unfetchableLines(
  shareRoot: string,
  tooLarge: readonly NamedAttachment[],
  unavailable: readonly NamedAttachment[],
  memoryCapBytes?: number,
): string[] {
  const out: string[] = [];
  if (tooLarge.length > 0) {
    const cap = memoryCapBytes === undefined ? '' : ` (limit ${formatBytes(memoryCapBytes)})`;
    out.push(
      `${tooLarge.length} attachment(s) are larger than this device will load${cap}: `
      + `${sample(shareRoot, tooLarge)}. They are still in the workspace and nothing is `
      + 'missing for anybody else — open them on a device with more memory.',
    );
  }
  if (unavailable.length > 0) {
    out.push(
      `${unavailable.length} attachment(s) are no longer held by the workspace store: `
      + `${sample(shareRoot, unavailable)}. Nothing on this device can fetch them; ask `
      + 'whoever still has a copy to add it again.',
    );
  }
  return out;
}

/**
 * The bucket where the bytes are here, as one sentence.
 *
 * Separate from the two above because it is the opposite claim, and three things
 * about the wording are load-bearing:
 *
 *  - It must not say the file changed. The branch it reports never computed a
 *    hash (that is the entire condition), and it fires just as readily for a file
 *    nobody has touched since it arrived.
 *  - It must not send the user to the download command. The file is on the disk;
 *    that command would correctly answer "already downloaded" and read as a
 *    contradiction.
 *  - It must say the consequence, because nothing else on any surface does: an
 *    edit made here cannot be detected, so it would not be shared.
 *
 * `bytes` is the size on this disk, which is what the stated limit is about.
 */
function uncheckableLine(
  shareRoot: string,
  uncheckable: readonly NamedAttachment[],
  memoryCapBytes?: number,
): string | null {
  if (uncheckable.length === 0) return null;
  const cap = memoryCapBytes === undefined ? '' : ` (limit ${formatBytes(memoryCapBytes)})`;
  return `${uncheckable.length} attachment(s) here are too large for this device to `
    + `check${cap}: ${sample(shareRoot, uncheckable)}. They are on this disk and nothing `
    + 'is missing for anybody else, but a change to one cannot be detected here, so it '
    + 'would not be shared.';
}

/**
 * A few names with their sizes, and an honest count of the rest.
 *
 * Share-relative, because a status-bar tooltip listing `Shared/img/diagram.png`
 * three times over is a wall the user reads none of, and because two files called
 * `diagram.png` in different folders are two different files, so the bare basename
 * would not do either.
 */
function sample(shareRoot: string, items: readonly NamedAttachment[]): string {
  const shown = items
    .slice(0, MAX_NAMED)
    .map((e) => `${relativeTo(shareRoot, e.path)} (${formatBytes(e.bytes)})`);
  if (items.length > MAX_NAMED) shown.push(`and ${items.length - MAX_NAMED} more`);
  return shown.join(', ');
}

function relativeTo(shareRoot: string, path: string): string {
  const prefix = `${shareRoot.replace(/\/+$/, '')}/`;
  return path.startsWith(prefix) ? path.slice(prefix.length) : path;
}

/** Results directory layout: what a scan found, what it did, and what you set aside, under one --out directory. */
import { createHash, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { appendFile, lstat, mkdir, open, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { createInterface } from 'node:readline';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { git, repoRoot } from './git.js';
import { BELIEVED, flagged, issuesOf, issueWeight } from './questions.js';

export const sha256 = text => createHash('sha256').update(text).digest('hex');
/** A stable 16-hex-character id derived from everything that determines a record's result. */
export const identity = (...parts) => sha256(JSON.stringify(parts)).slice(0, 16);
/** A short stable handle for a method's finding, the same across scans. */
export const findingId = method => identity('finding', method).slice(0, 8);

/**
 * What is closed on a finding. A rule's answer about a method is one finding whether the method's reading asked it or a request of
 * its own did, as a rule shown a document is, so a check about a method is also held by a closure on the method for that rule.
 */
export function closureOf(dismissals, finding) {
  const own = dismissals.get(finding.id);
  if (own?.kinds.size || !finding.rule || !finding.method) return own;
  const onMethod = dismissals.get(findingId(finding.method));
  return onMethod?.kinds.has(finding.rule) ? { ...onMethod, kinds: new Set([finding.rule]) } : own;
}

/**
 * How far above the reading a kind was closed at a later one has to be before the kind is listed again. Two readings of the same
 * code differ by a few points, so a smaller step would bring back an issue nothing has happened to.
 */
export const RISEN = 0.15;
/**
 * Whether a closure still covers a kind now read at `probability`. One closed before readings were kept with it, or closed on a
 * problem that has no reading, holds until it is reopened.
 */
export const stillClosed = (held, kind, probability) => Boolean(held?.kinds.has(kind)) && !(probability - held.readings.get(kind)?.probability >= RISEN);
/** A finding with what is closed on it, and what was closed and has risen since, so a listing can say why it is back. */
export function withClosure(dismissals, finding) {
  const held = closureOf(dismissals, finding);
  if (!held?.kinds.size) return finding;
  const risen = issuesOf({ ...finding, closed: null }, 0).filter(issue => held.kinds.has(issue.label) && !stillClosed(held, issue.label, issue.probability))
    .map(issue => ({ kind: issue.label, ...held.readings.get(issue.label) }));
  const back = new Set(risen.map(item => item.kind));
  return { ...finding, closed: { kinds: [...held.kinds].filter(kind => !back.has(kind)), at: held.at, reason: held.reason, ...(risen.length ? { risen } : {}) } };
}

const plain = value => value !== null && typeof value === 'object' && typeof value.toJSON !== 'function'
  && (Array.isArray(value) || [Object.prototype, null].includes(Object.getPrototypeOf(value)));
const skipped = value => value === undefined || typeof value === 'function' || typeof value === 'symbol';

/**
 * `JSON.stringify(value, null, 2)` in pieces, each ending at a token, so a value longer than the longest string Node can build is
 * still written. The pieces join to exactly what JSON.stringify returns. Arrays and plain objects near the top are opened here;
 * anything deeper is one piece, since it is a single method or test and nowhere near that size.
 */
export function* jsonPieces(value, depth = 0) {
  if (!plain(value) || depth > 2) {
    const text = JSON.stringify(value, null, 2);
    yield depth ? text.replaceAll('\n', `\n${'  '.repeat(depth)}`) : text;
    return;
  }
  const pad = '  '.repeat(depth), inner = '  '.repeat(depth + 1);
  if (Array.isArray(value)) {
    if (!value.length) { yield '[]'; return; }
    yield '[\n';
    for (let index = 0; index < value.length; index++) {
      yield inner;
      if (skipped(value[index])) yield 'null'; else yield* jsonPieces(value[index], depth + 1);
      yield index < value.length - 1 ? ',\n' : '\n';
    }
    yield `${pad}]`;
    return;
  }
  // Each property is read once, as JSON.stringify reads it: a getter runs once.
  const entries = Object.keys(value).map(key => [key, value[key]]).filter(([, item]) => !skipped(item));
  if (!entries.length) { yield '{}'; return; }
  yield '{\n';
  for (const [index, [key, item]] of entries.entries()) {
    yield `${inner}${JSON.stringify(key)}: `;
    yield* jsonPieces(item, depth + 1);
    yield index < entries.length - 1 ? ',\n' : '\n';
  }
  yield `${pad}}`;
}

/** The pieces of `jsonPieces` gathered into strings of about a megabyte, each still ending at a token. */
export function* jsonChunks(value) {
  let chunk = '';
  for (const piece of jsonPieces(value)) {
    chunk += piece;
    if (chunk.length > 1 << 20) { yield chunk; chunk = ''; }
  }
  if (chunk) yield chunk;
}

export async function writeJson(path, value) {
  await mkdir(dirname(path), { recursive: true });
  const tmp = `${path}.${randomUUID()}.tmp`;
  try {
    const handle = await open(tmp, 'w');
    try {
      for (const chunk of jsonChunks(value)) await handle.write(chunk);
      await handle.write('\n');
    } finally { await handle.close(); }
    await rename(tmp, path);
  } finally { await rm(tmp, { force: true }); }
}

/**
 * A scan is a header in scan.json and one line per source file in files.jsonl beside it. Written as one JSON document, the
 * scan of a 50,000-file repository was longer than the longest string Node can build, and the run died after parsing.
 */
export async function writeScan(dir, scan) {
  await mkdir(dir, { recursive: true });
  const tmp = join(dir, `files.jsonl.${randomUUID()}.tmp`);
  try {
    const handle = await open(tmp, 'w');
    try {
      let chunk = '';
      for (const file of scan.files) {
        chunk += JSON.stringify(file) + '\n';
        if (chunk.length > 1 << 20) { await handle.write(chunk); chunk = ''; }
      }
      await handle.write(chunk);
    } finally { await handle.close(); }
    await rename(tmp, join(dir, 'files.jsonl'));
  } finally { await rm(tmp, { force: true }); }
  await writeJson(join(dir, 'scan.json'), { ...scan, files: 'files.jsonl' });
}

export async function readScan(dir) {
  const scan = await readJson(join(dir, 'scan.json'), null);
  if (!scan || Array.isArray(scan.files) || !scan.files) return scan;
  const files = [];
  const lines = createInterface({ input: createReadStream(join(dir, scan.files), 'utf8'), crlfDelay: Infinity });
  for await (const line of lines) if (line) files.push(JSON.parse(line));
  return { ...scan, files };
}

export async function readJson(path, fallback) {
  try { return JSON.parse(await readFile(path, 'utf8')); }
  catch (error) { if (error.code === 'ENOENT') return fallback; throw error; }
}

const RUN_ROWS = ['visited', 'broken', 'failed'];
/** A running scan publishes its counters only after the new answer rows are on disk. */
async function readRun(path) {
  const record = await readJson(path, null);
  if (!record || record.journal_bytes === undefined) return record;
  const { journal_bytes: bytes, ...run } = record;
  const journal = await readFile(join(dirname(path), 'progress.jsonl'));
  if (!Number.isSafeInteger(bytes) || bytes < 0 || journal.length < bytes || (bytes && journal[bytes - 1] !== 10)) {
    throw new Error(`Incomplete scan checkpoint: ${path}`);
  }
  for (const key of RUN_ROWS) run[key] = [];
  // An append interrupted before the header was replaced belongs to the next checkpoint. Ignore that tail, including a
  // partial JSON line. Keep the journal after finalization so a reader holding the previous header can still finish reading it.
  for (const line of journal.subarray(0, bytes).toString('utf8').split('\n').filter(Boolean)) {
    const batch = JSON.parse(line);
    for (const key of RUN_ROWS) run[key].push(...batch[key]);
  }
  return run;
}

/** The results directory: --out, else .perch under the enclosing git root (or the working directory). */
export async function resolveOut(out, cwd = process.cwd()) {
  if (out) return resolve(cwd, out);
  return join(await repoRoot(cwd).catch(() => cwd), '.perch');
}

/**
 * A path in the results directory, refused when it, or a directory between it and the results directory, is a symbolic link.
 * The results directory is .perch in the repository being scanned, and a repository can commit a link there: a scan writing
 * through it would replace a file outside the repository with perch's output, as whoever ran the scan. A path outside the
 * results directory, such as the page --html names, is the one you gave and is not checked.
 */
export async function writable(out, path) {
  const parts = relative(out, path).split(sep).filter(Boolean);
  if (parts[0] === '..') return path;
  for (let i = 0; i <= parts.length; i++) {
    const at = join(out, ...parts.slice(0, i));
    const stat = await lstat(at).catch(error => { if (error.code === 'ENOENT') return null; throw error; });
    // Nothing below a missing directory exists either.
    if (!stat) break;
    if (stat.isSymbolicLink()) throw new Error(`${at} is a symbolic link. perch does not write through links in its results directory; remove it and run again.`);
  }
  return path;
}

async function entries(dir) {
  try { return await readdir(dir, { withFileTypes: true }); }
  catch (error) { if (error.code === 'ENOENT') return []; throw error; }
}

/** Lines of a broken rule's unit worth printing; past this it is a file to open, not a thing to read in a terminal. */
const SOURCE_LINES = 40;
/**
 * What you have closed, and what that covers. Closing an issue is you saying perch was wrong about this, or that you know and are
 * not changing it, and neither stops being true because the code around it moved, so a closure holds until you take it back, or
 * until a scan is much surer of the problem than it was when you closed it: that reading is one you have not looked at.
 *
 * It covers the kinds that were on the issue when you closed it and nothing else. Closing a method for being undocumented is not
 * a promise that nothing will ever be wrong with it, so a defect that turns up in it later is a new thing and is listed.
 */
function closures(events) {
  const byId = new Map();
  for (const event of events) {
    const held = byId.get(event.id) ?? { kinds: new Set(), readings: new Map(), at: null, reason: null };
    if (event.type === 'dismissed') Object.assign(held, { at: event.at, reason: event.reason ?? null });
    for (const kind of event.kinds ?? []) {
      if (event.type !== 'dismissed') { held.kinds.delete(kind); continue; }
      held.kinds.add(kind);
      const probability = event.probabilities?.[kind];
      if (probability === undefined) held.readings.delete(kind); else held.readings.set(kind, { probability, at: event.at, reason: event.reason ?? null });
    }
    // Reopening without naming a kind takes the whole thing back.
    if (event.type === 'reopened' && !event.kinds?.length) held.kinds.clear();
    byId.set(event.id, held);
  }
  return byId;
}
const byCreation = (a, b) => (a.created_at ?? '').localeCompare(b.created_at ?? '') || a.id.localeCompare(b.id);
/** Ranked on the worst thing alone. `issuesOf` hands them back strongest first, so the head is that, and a method with one
 * thing at 90% belongs above a method with five at 60%. */
const surest = (finding, min) => issuesOf(finding, min)[0]?.probability ?? 0;

export function openStore(out) {
  const records = async (kind, file) => {
    const list = [];
    for (const entry of await entries(join(out, kind))) {
      const path = join(out, kind, entry.name, file);
      const record = !entry.isDirectory() ? null : kind === 'runs' ? await readRun(path) : kind === 'scans' ? await readScan(join(out, kind, entry.name)) : await readJson(path, null);
      if (record) list.push(record);
    }
    return list.sort(byCreation);
  };
  const store = {
    out,
    scanDir: id => join(out, 'scans', id),
    runDir: id => join(out, 'runs', id),
    /**
     * A run folder holds every answer the run got, and answers are the endpoint's to keep, so only the current run stays. A scan
     * folder is the parse of one commit, and only the current one is ever reused.
     */
    async prune(kind, id) {
      for (const entry of await entries(join(out, kind))) if (entry.isDirectory() && entry.name !== id)
        await rm(join(out, kind, entry.name), { recursive: true, force: true });
    },
    /** Append each batch once; the completed or failed run still has a self-contained run.json. Calls must be awaited. */
    async startRun(run) {
      const path = join(store.runDir(run.id), 'run.json');
      const journal = join(store.runDir(run.id), 'progress.jsonl');
      await writable(out, journal);
      await writeJson(path, run);
      await writeFile(journal, '');
      const lengths = Object.fromEntries(RUN_ROWS.map(key => [key, 0]));
      let bytes = 0;
      return async (final = false) => {
        if (final) { await writeJson(path, run); return; }
        const batch = Object.fromEntries(RUN_ROWS.map(key => [key, run[key].slice(lengths[key])]));
        if (RUN_ROWS.some(key => batch[key].length)) {
          const line = JSON.stringify(batch) + '\n';
          await appendFile(journal, line);
          bytes += Buffer.byteLength(line);
          for (const key of RUN_ROWS) lengths[key] = run[key].length;
        }
        const { visited, broken, failed, ...header } = run;
        await writeJson(path, { ...header, journal_bytes: bytes });
      };
    },
    /** Ignore generated results while allowing closures and the default rule directory to be committed. */
    async exclude(root) {
      // relative, not a '/' prefix: on Windows git names the root C:/repo and the results directory is C:\repo\.perch.
      const inside = relative(root, out);
      if (!inside || inside === '..' || inside.startsWith('..' + sep) || isAbsolute(inside)) return;
      const path = join(out, '.gitignore');
      const rules = inside === '.perch' ? '!rules/\n' : '';
      const wanted = '# Written by perch. Rules and closures are committed; scan output is not.\n/*\n!closed.jsonl\n' + rules;
      await writable(out, path);
      if (await readFile(path, 'utf8').catch(error => { if (error.code === 'ENOENT') return null; throw error; }) === wanted) return;
      await mkdir(out, { recursive: true });
      await writeFile(path, wanted);
    },
    /**
     * What the last scan found, rewritten whole every time. Nothing here is a cache of a model answer: a scan asks every question
     * of everything it covers, so what is on disk is what that run said and nothing older is hiding behind it.
     *
     * What you decided is kept apart. A dismissal is a judgement you made and has to survive the next run; an answer does not.
     */
    scanPath: join(out, 'scan.jsonl'),
    closedPath: join(out, 'closed.jsonl'),
    /** Everything the last run did, written whether or not anyone asked to watch it, which is when you want it. */
    logPath: join(out, 'scan.log'),
    async startLog() {
      await writable(out, store.logPath);
      await mkdir(out, { recursive: true });
      await writeFile(store.logPath, `${new Date().toISOString()} perch\n`);
      // A line the log could not take must not end the run it describes, so it is said once on stderr and the run goes on.
      let warned = false;
      // One write at a time, taking every line that arrived while the last one was being written. A large repository logs
      // hundreds of lines a second while it is parsed, and a write each, all open at once, used every file the process may open:
      // the scan then failed on the next file it read (EMFILE, 2026-10-21).
      let queued = '', writing = Promise.resolve(), next = null;
      return line => {
        queued += `${new Date().toISOString()} ${line}\n`;
        next ??= writing = writing.then(() => {
          const text = queued;
          queued = ''; next = null;
          return appendFile(store.logPath, text).catch(error => {
            if (!warned) process.stderr.write(`perch: could not write ${store.logPath}: ${error.message}; the run goes on without its log\n`);
            warned = true;
          });
        });
        return next;
      };
    },
    /** Enough of the end to show what a run was doing when it stopped, which is what doctor prints when one did not finish. */
    async tail(count = 20) {
      // No log is a run that never started one; one that is there and unreadable is an error doctor has to show.
      const text = await readFile(store.logPath, 'utf8').catch(error => { if (error.code === 'ENOENT') return ''; throw error; });
      return text.split('\n').filter(Boolean).slice(-count);
    },
    // Read and written a line at a time: a large repository's coverage answers are longer than any one string Node can build.
    async readLines(path) {
      const rows = [];
      try {
        for await (const line of createInterface({ input: createReadStream(path, 'utf8'), crlfDelay: Infinity })) if (line) rows.push(JSON.parse(line));
      } catch (error) { if (error.code === 'ENOENT') return []; throw error; }
      return rows;
    },
    /** Rows added to the end of a .jsonl file, as a run that keeps what each answer cost while it goes writes them. */
    async appendLines(path, rows) {
      await writable(out, path);
      await mkdir(dirname(path), { recursive: true });
      await appendFile(path, rows.map(row => JSON.stringify(row) + '\n').join(''));
    },
    async writeLines(path, rows) {
      // Written beside and moved into place, the way writeJson does. A crash partway through a direct write leaves the file every
      // command reads truncated at whatever line it reached, which reads as a scan that found less rather than as a broken file.
      // The directory the file is in, which is the store's own only for a file at its top.
      await writable(out, path);
      await mkdir(dirname(path), { recursive: true });
      const tmp = `${path}.${randomUUID()}.tmp`;
      try {
        const handle = await open(tmp, 'w');
        try {
          let chunk = '';
          for (const row of rows) {
            chunk += JSON.stringify(row) + '\n';
            if (chunk.length > 1 << 20) { await handle.write(chunk); chunk = ''; }
          }
          await handle.write(chunk);
        } finally { await handle.close(); }
        await rename(tmp, path);
      } finally { await rm(tmp, { force: true }); }
    },
    /** What the last scan read, every rule it checked, and what you have set aside. */
    async indexes() {
      const latest = new Map(), checks = new Map();
      for (const event of await store.readLines(store.scanPath)) {
        // A method reading is keyed by its method so the scan's own list can join to it. A rule checked against a file may be
        // about a file with no methods at all, so it is keyed by its own id and stands on its own.
        if (event.rule) checks.set(event.id, event);
        else if (event.id && event.answers_set) latest.set(event.method, event);
      }
      return { latest, dismissals: closures(await store.readLines(store.closedPath)), checks };
    },
    /** One scan's findings, replacing the last scan's. */
    recordScan(findings) { return store.writeLines(store.scanPath, findings); },
    /**
     * Set a finding aside, or put it back. Appended, since it is a decision and the next run must still see it. `kinds` says what
     * the closure covers; left out, it covers what the issue carries now, which is what you were looking at when you closed it.
     */
    async decide(type, finding, { kinds = null, reason = null } = {}) {
      // Closing without naming kinds covers what the issue was listing, at the floors a listing reads. Not everything the answers
      // hold: a one-line function listed for a 67% comment carries a 10% buffer overflow as well, and closing the comment used to
      // set that aside too, so a real one arriving later would never be shown. Reopening without naming them takes the whole
      // thing back, so it names none: the kinds it would otherwise list are the live ones, which were never closed.
      const covered = type === 'dismissed' ? { kinds: kinds ?? issuesOf(finding, BELIEVED).map(issue => issue.label), reason } : kinds ? { kinds } : {};
      // How sure the scan was of each kind, which is what you were looking at when you closed it. A later reading is held against it.
      const read = type === 'dismissed' ? issuesOf({ ...finding, closed: null }, 0).filter(issue => covered.kinds.includes(issue.label)) : [];
      const probabilities = read.length ? { probabilities: Object.fromEntries(read.map(issue => [issue.label, issue.probability])) } : {};
      const event = { type, at: new Date().toISOString(), id: finding.id, method: finding.method ?? null, path: finding.path, name: finding.name, line: finding.line, ...covered, ...probabilities };
      await writable(out, store.closedPath);
      await mkdir(out, { recursive: true });
      await appendFile(store.closedPath, JSON.stringify(event) + '\n');
      return event;
    },
    dismiss(finding, reason, kinds = null) { return store.decide('dismissed', finding, { kinds, reason }); },
    /** What is closed, by id: the kinds each closure covers, when and why. */
    async closures() { return closures(await store.readLines(store.closedPath)); },
    reopen(finding, kinds = null) { return store.decide('reopened', finding, { kinds }); },
    /** The latest System One reading of each method. */
    async latestFindings() {
      const { latest } = await store.indexes();
      return [...latest.values()].map(finding => ({ ...finding }));
    },
    /**
     * Every method with an issue at probability `min` or more, strongest first: System One's answers for the methods it has read, joined
     * with the latest scan's metrics for every method, so a method too complex by the metrics is an issue whether or not it was read.
     */
    async issues(min = 0.5, { scan = null, all = false } = {}) {
      const findings = await store.latestFindings();
      const { dismissals, checks } = await store.indexes();
      scan ??= await store.latestScan();
      const byMethod = new Map(findings.map(finding => [finding.method, finding]));
      const every = [];
      if (scan) {
        const seen = new Set();
        for (const file of scan.files ?? []) {
          if (file.test) continue;
          for (const method of file.methods) {
            seen.add(method.id);
            // A test case in a source file, Rust's `#[cfg(test)] mod tests`, and the helpers beside it are tests, not code with
            // issues of its own.
            if (method.test || method.support) continue;
            const reading = byMethod.get(method.id);
            const base = { metrics: method.metrics, file: file.metrics };
            // Answers about a method that has since changed are stale; the metrics are always about the code as it is.
            every.push(reading && reading.hash === method.hash ? { ...reading, ...base } : { id: findingId(method.id), method: method.id, path: file.path, name: method.qualified_name, line: method.line, end_line: method.end_line, hash: method.hash, revision: scan.revision, root: scan.root, at: scan.created_at, unread: true, ...base });
          }
        }
        for (const finding of findings) if (!seen.has(finding.method)) every.push(finding);
      } else every.push(...findings);
      // Listed when the scan believes at least one thing about the method, ranked by what its problems are expected to cost.
      // The ranking counts every answer at its probability, so a method kept for one issue at 80% still sorts on all of them.
      // A rule checked against a file is its own finding: it may be about a file with no methods at all, so it does not join
      // the scan's list. One that passed carries nothing to report and falls out below with everything else that is quiet.
      for (const event of checks.values()) every.push({ ...event, lint: { rule: event.rule, broken: event.broken, text: event.text ?? null, said: event.said ?? null } });
      return every.map(finding => {
        const decided = withClosure(dismissals, finding), { closed } = decided;
        if (!closed) return finding;
        // Closed when nothing is left live on it, and still listed by `perch issues --closed` either way, which is why what it
        // is kept for is counted without the closure rather than with it.
        return { ...decided, ...(issuesOf(decided, min).length ? {} : { dismissed: { at: closed.at, reason: closed.reason } }) };
      // Surest first. What a method's worst problem is likeliest to be is the thing a list is read for; expected cost breaks the
      // tie, so two methods perch is equally sure about are ordered by what they would cost.
      }).filter(event => all || issuesOf({ ...event, closed: null }, min).length).sort((a, b) => surest(b, min) - surest(a, min) || issueWeight(b) - issueWeight(a));
    },
    /** Flagged methods at probability `min` or more, most likely first. */
    async findings(min = BELIEVED) {
      // Judged at the same threshold the list was built with. Left to its own default it judges at zero, which since --min 0
      // means every floor is off would call a defect at 0.3 a finding.
      return (await store.issues(min)).filter(event => flagged(event, min)).sort((a, b) => surest(b, min) - surest(a, min) || issueWeight(b) - issueWeight(a));
    },
    /** The finding with this id or unique id prefix. */
    async findFinding(ref) {
      const matches = (await store.issues(0.5, { all: true })).filter(event => event.id?.startsWith(ref));
      if (matches.length === 1) return matches[0];
      if (matches.length) throw new Error(`finding id ${ref} is ambiguous: ${matches.map(event => event.id).join(', ')}`);
      throw new Error(`no finding ${ref}; run perch issues to list them`);
    },
    /** Fill in the pointed-at source line for findings recorded without one, reading it from git at their commit. */
    async withSourceLines(findings) {
      const root = (await store.listRuns()).at(-1)?.root;
      if (!root) return findings;
      const blobs = new Map();
      // A blob that is not at that revision is an ordinary absence: the file was added since, or renamed. Anything else is git
      // failing, and a finding printed without the code it is about is worth less than knowing why.
      const linesOf = async finding => {
        const key = `${finding.revision}:${finding.path}`;
        if (!blobs.has(key)) {
          const lines = await git(['show', key], root).then(text => text.split('\n'))
            .catch(error => { if (/does not exist|unknown revision|no such path/i.test(error.message)) return null; throw error; });
          blobs.set(key, lines);
        }
        return blobs.get(key);
      };
      for (const finding of findings) {
        // A broken rule is read by deciding whether to change the code, so the code it was asked about comes with it.
        if (finding.lint && !finding.lint.source) {
          const lines = (await linesOf(finding)) ?? [];
          const from = finding.line ?? 1, to = Math.min(finding.end_line ?? from, from + SOURCE_LINES - 1);
          finding.lint.source = lines.slice(from - 1, to).map((text, index) => `${String(from + index).padStart(5)}| ${text}`).join('\n');
          finding.lint.more = Math.max(0, (finding.end_line ?? from) - to);
        }
      }
      return findings;
    },
    listRuns: () => records('runs', 'run.json'),
    listScans: () => records('scans', 'scan.json'),
    async latestRun() { return (await store.listRuns()).at(-1) ?? null; },
    /**
     * The tree an issue list is joined against, so a method this does not hold is a method that is gone. Scans are read in the
     * order they were made, which is what makes the last one the current one.
     */
    async latestScan() { return (await store.listScans()).at(-1) ?? null; },
  };
  return store;
}

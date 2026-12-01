// Tests for stats-runner.mjs: run with `node --test stats-runner.test.mjs` (about 40 s).
// The stats steps are replaced by a fake job (prints progress, sleeps), so this checks
// the runner's own job: when the box is free, which video belongs to which match,
// freezing a job when a court goes live, and the ledger.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { busyReasons, sessionsOf, concatFor, planJobs, fileStartMs, videoStateOf, readListed, videoToDelete } from './stats-runner.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'stats-runner-'));
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const pad = (n) => String(n).padStart(2, '0');
const stamp = (ms) => { const d = new Date(ms); return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`; };
const fakeStreamer = (host) => spawn('bash', ['-c',
  `exec -a ffmpeg ${JSON.stringify(process.execPath)} -e 'setTimeout(()=>{},1e6)' -- -i rtsp://u:p@${host}:554/cam -f flv rtmp://a.rtmp.youtube.com/live2/SECRETKEY`],
{ stdio: 'ignore' });
const until = async (fn, ms, what) => {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) { if (fn()) return; await wait(200); }
  assert.fail(`timed out waiting for: ${what}`);
};
const read = (f) => { try { return fs.readFileSync(f, 'utf8'); } catch { return ''; } };
const procState = (pid) => { try { return execFileSync('ps', ['-o', 'stat=', '-p', String(pid)], { encoding: 'utf8' }).trim(); } catch { return ''; } };

test('pure parts: busy reasons, recordings, the match video list, the job plan', () => {
  const hints = new Map([['court1', '@10.0.0.12'], ['court2', '@10.0.0.11']]);
  const now = Date.now();
  const ps = [
    '101 ffmpeg -i rtsp://u:p@10.0.0.12:554/cam -f flv rtmp://a.rtmp.youtube.com/live2/KEY',
    '102 ffmpeg -nostdin -i rtsp://u:p@10.0.0.11:554/Streaming/Channels/102 -f hls /home/x/hlscam/stream.m3u8',
    '103 node /usr/bin/streamer',
  ].join('\n');
  assert.deepEqual(busyReasons({ ps, hints, ignore: ['/hlscam/'], nowMs: now }), ['court1 live']);
  // the preview alone is not busy; our own ffmpeg is not busy
  assert.deepEqual(busyReasons({ ps: ps.split('\n').slice(1).join('\n'), hints, ignore: ['/hlscam/'] }), []);
  assert.deepEqual(busyReasons({ ps: '7 ffmpeg -f concat -i /r/stats-out/j/list.ffconcat -f rawvideo -', hints, ownMarks: ['/r/stats-out'] }), []);
  // reels and the recorder's grace time are busy
  assert.deepEqual(busyReasons({ ps: '8 python3 /x/scripts/reframe_ball.py in.mp4', hints }), ['a reel is being made']);
  assert.deepEqual(busyReasons({ ps: '9 ffmpeg -i list.txt -c:v libx264 /home/x/hl-out/c/reel.mp4', hints }), ['another ffmpeg is running (reel or stream work)']);
  assert.deepEqual(busyReasons({ ps: '9 ffmpeg -i rtsp://x -f segment /home/x/dropshot-tournament/recordings/court1/c.mkv', hints }), ['the recorder is still recording']);
  // a match being played counts only while the match log's status is fresh
  const ms = { updatedMs: now - 10_000, courts: { court2: { state: 'playing' } } };
  assert.deepEqual(busyReasons({ ps: '', hints, matchStatus: ms, nowMs: now }), ['court2 match being played']);
  assert.deepEqual(busyReasons({ ps: '', hints, matchStatus: { ...ms, updatedMs: now - 10 * 60_000 }, nowMs: now }), []);
  assert.deepEqual(busyReasons({ ps: '', hints, tempC: 82 }), []);
  assert.deepEqual(busyReasons({ ps: '', hints, tempC: 91 }), ['box hot (90 °C or more)']);
  assert.deepEqual(busyReasons({ ps: '', hints, freeGB: 14 }), ['disk low (under 15 GB free)']);
  // a stream that reads from the preview is still busy (the preview exception never covers streaming out)
  assert.deepEqual(busyReasons({ ps: '5 ffmpeg -i /home/x/hlscam/stream.m3u8 -f flv rtmp://a/KEY', hints, ignore: ['/hlscam/'] }), ['another ffmpeg is running (reel or stream work)']);
  assert.deepEqual(busyReasons({ ps: '', hints, freeGB: 80 }), []);
  // the stream key never shows up in the reasons
  assert.ok(!busyReasons({ ps, hints }).join().includes('KEY'));

  const t0 = new Date(2026, 10, 22, 20, 0, 0).getTime();
  assert.equal(fileStartMs('court1-20261122-200000.mkv'), t0);
  const names = ['court1-20261122-200000.mkv', 'court1-20261122-201000.mkv', 'court1-20261122-213000.mkv', 'junk.mkv'];
  const durs = { 'court1-20261122-200000.mkv': 600, 'court1-20261122-201000.mkv': 300, 'court1-20261122-213000.mkv': 600 };
  const ss = sessionsOf(names, (n) => durs[n] ?? null);
  assert.equal(ss.length, 2, 'a 75-minute gap splits the recordings');
  assert.equal(ss[0].endMs, t0 + 900_000);

  // a match 20:05-20:12 -> the second half of file 1 and the first 2 minutes of file 2
  const c = concatFor('/r/court1', ss[0].files, t0 + 300_000, t0 + 720_000);
  assert.equal(c.body, "ffconcat version 1.0\nfile '/r/court1/court1-20261122-200000.mkv'\ninpoint 300.00\nduration 300.00\n" +
    "file '/r/court1/court1-20261122-201000.mkv'\noutpoint 120.00\nduration 120.00\n");
  assert.equal(c.heldS, 420);

  const sessionsByCourt = new Map([['court1', ss], ['court2', sessionsOf(['court2-20261122-200000.mkv'], () => 600)]]);
  const matches = [
    { court: 'court1', n: 1, startMs: t0 + 300_000, endMs: t0 + 720_000, red_team: 'A & B', blue_team: 'C & D', checks: [] },
    { court: 'court1', n: 2, startMs: t0 + 5_430_000, endMs: null, red_team: 'E & F', blue_team: null, checks: [] },
  ];
  const jobs = planJobs({ matches, sessionsByCourt, nowMs: t0 + 4 * 3600_000 });
  assert.deepEqual(jobs.map((j) => [j.id, j.kind, j.teams]), [
    ['court2-20261122-200000-rec', 'recording', 'no match found in the match log'],
    ['court1-20261122-200500', 'match', 'A & B vs C & D'],
    ['court1-20261122-213030', 'match', 'E & F vs ?'],
  ]);
  assert.equal(jobs[1].ws, t0 + 270_000, 'starts 30 s before the first point');
  // the match log's court id rides along, so it can be checked against courts.json (review 2026-11-24)
  const withId = planJobs({ matches: [{ ...matches[0], court_id: 'id-1' }], sessionsByCourt, nowMs: t0 + 4 * 3600_000 });
  assert.deepEqual(withId.filter((j) => j.kind === 'match').map((j) => j.logCourtId), ['id-1']);
  assert.ok(withId.filter((j) => j.kind === 'recording').every((j) => j.logCourtId === undefined));
  assert.equal(jobs[2].we, ss[1].endMs, 'a match never closed ends with its recording');
  assert.match(jobs[2].checks.join(), /never closed/);
  // a 4-hour recording with no match in it becomes 3 pieces of 80 minutes (memory)
  const long = planJobs({ matches: [], sessionsByCourt: new Map([['court2', sessionsOf(['court2-20261122-200000.mkv'], () => 4 * 3600)]]), nowMs: t0 + 9 * 3600_000 });
  assert.deepEqual(long.map((j) => (j.we - j.ws) / 60_000), [80, 80, 80]);
  assert.equal(long[2].we, t0 + 4 * 3600_000);
  // a "match" that ran all day (names never changed) is cut into parts of 90 minutes or less
  const allDay = planJobs({ matches: [{ court: 'court2', n: 1, startMs: t0 + 30_000, endMs: t0 + 6 * 3600_000, red_team: 'X', blue_team: 'Y', checks: [] }],
    sessionsByCourt: new Map([['court2', sessionsOf(['court2-20261122-200000.mkv'], () => 6 * 3600)]]), nowMs: t0 + 9 * 3600_000 });
  assert.deepEqual(allDay.map((j) => [j.id.slice(-3), Math.round((j.we - j.ws) / 60_000)]), [['030', 90], ['-p2', 90], ['-p3', 90], ['-p4', 90]]);
  assert.match(allDay[3].title, /part 4 of 4/);
  // an open match whose recording ended minutes ago waits, and its recording is not done as "no match" meanwhile
  const waiting = planJobs({ matches: [matches[1]], sessionsByCourt, nowMs: ss[1].endMs + 5 * 60_000 });
  assert.ok(!waiting.some((j) => j.kind === 'recording' && j.court === 'court1' && j.ws === ss[1].startMs), JSON.stringify(waiting.map((j) => j.id)));
  // ...and its video is marked to keep, up to the end of its recording
  assert.deepEqual(waiting.waiting, [{ court: 'court1', ws: t0 + 5_400_000, we: ss[1].endMs }]);
  // while that court is live, its open match and its current recording wait
  const live = planJobs({ matches, sessionsByCourt, live: new Set(['court1', 'court2']), nowMs: t0 + 4 * 3600_000 });
  assert.deepEqual(live.map((j) => j.id), ['court1-20261122-200500']);
  assert.deepEqual(live.waiting, [{ court: 'court1', ws: t0 + 5_400_000, we: Infinity }], 'a live court keeps everything after an open match starts');
});

test('a video file is deleted only when every stats job reading it is finished with the video', () => {
  const t0 = new Date(2026, 10, 22, 20, 0, 0).getTime();
  const names = ['court1-20261122-200000.mkv', 'court1-20261122-201000.mkv', 'court1-20261122-202000.mkv', 'court1-20261122-203000.mkv'];
  const ss = sessionsOf(names, () => 600).map((x) => ({ ...x, dir: '/r/court1' }));
  const sessionsByCourt = new Map([['court1', ss]]);
  // job A (20:02-20:12) reads files 1-2, job B (20:21-20:25) reads file 3, no job reads file 4 (20:30-20:40)
  const A = { id: 'A', court: 'court1', ws: t0 + 120_000, we: t0 + 720_000 };
  const B = { id: 'B', court: 'court1', ws: t0 + 1_260_000, we: t0 + 1_500_000 };
  const st = { A: 'finished', B: 'needed', D: 'needed', E: 'none', OLD: 'needed' };
  const end = t0 + 2_400_000; // the recording ended 20:40, every file last written by then
  const del = (over = {}) => videoToDelete({ sessionsByCourt, jobs: [A, B], stateOf: (id) => st[id] ?? 'needed', mtimeOf: () => end, nowMs: end + 31 * 60_000, ...over })
    .map((d) => d.name.slice(-10, -4));
  assert.deepEqual(del(), ['200000', '201000'], 'A done: its 2 files go; B waiting: file 3 stays; file 4: no job, not a day yet');
  assert.match(videoToDelete({ sessionsByCourt, jobs: [A], stateOf: () => 'finished', mtimeOf: () => end, nowMs: end + 31 * 60_000 })[0].why, /stats done \(A\)/);
  // a file shared with a job still waiting stays
  assert.deepEqual(del({ jobs: [A, B, { id: 'D', court: 'court1', ws: t0 + 700_000, we: t0 + 900_000 }] }), ['200000']);
  // a prepared job reading the file (its list.ffconcat) protects it even if the plan moved on
  assert.deepEqual(del({ listed: new Map([['/r/court1/court1-20261122-200000.mkv', ['OLD']]]) }), ['201000']);
  // a match still open on the court keeps everything it covers
  assert.deepEqual(del({ waiting: [{ court: 'court1', ws: t0, we: Infinity }] }), []);
  assert.deepEqual(del({ waiting: [{ court: 'court2', ws: t0, we: Infinity }] }), ['200000', '201000'], 'only its own court');
  // too fresh: ended or written under 30 minutes ago
  const ownEnd = (f) => fileStartMs(path.basename(f)) + 600_000; // each file last written when it ended
  assert.deepEqual(del({ nowMs: end + 5 * 60_000, mtimeOf: ownEnd }), ['200000'], 'at 20:45 file 1 (ended 20:10) goes, file 2 (ended 20:20) waits');
  assert.deepEqual(del({ mtimeOf: () => end + 25 * 60_000 }), [], 'written 6 minutes ago');
  assert.deepEqual(del({ mtimeOf: () => null }), [], 'gone meanwhile');
  // a day after the recording ended, footage no job reads goes too; a skipped job counts as not reading it
  const day = end + 24 * 3600_000 + 60_000;
  assert.deepEqual(del({ nowMs: day, mtimeOf: () => end }), ['200000', '201000', '203000']);
  const skipped = videoToDelete({ sessionsByCourt, jobs: [A, B, { id: 'E', court: 'court1', ws: t0 + 1_900_000, we: t0 + 1_950_000 }], stateOf: (id) => st[id], mtimeOf: () => end, nowMs: day });
  assert.match(skipped.at(-1).why, /no stats job reads it \(E skipped\); its recording ended over a day ago/);
  assert.deepEqual(del({ jobs: [A, B, { id: 'E', court: 'court1', ws: t0 + 1_900_000, we: t0 + 1_950_000 }] }), ['200000', '201000'], 'skipped footage waits a day');
  // review 2026-11-29: a prepared job reads only its own list. When the match log later gives it more
  // time (end moved later), that extra time was never read: keep it, don't count it as done
  const grown = videoToDelete({ sessionsByCourt, jobs: [A], stateOf: () => 'finished', mtimeOf: () => end, nowMs: day,
    preparedOf: (id) => (id === 'A' ? { ws: t0 + 120_000, we: t0 + 500_000 } : null),
    listed: new Map([['/r/court1/court1-20261122-200000.mkv', ['A']]]) });
  assert.deepEqual(grown.map((d) => d.name.slice(-10, -4)), ['202000', '203000'], 'files 1-2 kept; 3-4 (no job) go after a day');
  assert.deepEqual(grown.held.map((h) => [path.basename(h.file).slice(-10, -4), /times changed .*delete that job's folder/.test(h.kind), h.why]), [['200000', true, 'A'], ['201000', true, 'A']]);
  // ...but a file another job did read (its list names it) follows the usual rule once that job is done
  const readByOther = videoToDelete({ sessionsByCourt, jobs: [A], stateOf: () => 'finished', mtimeOf: () => end, nowMs: day,
    preparedOf: (id) => (id === 'A' ? { ws: t0 + 120_000, we: t0 + 500_000 } : null),
    listed: new Map([['/r/court1/court1-20261122-200000.mkv', ['A']], ['/r/court1/court1-20261122-201000.mkv', ['R']]]) });
  assert.deepEqual(readByOther.map((d) => d.name.slice(-10, -4)), ['201000', '202000', '203000']);
  // ...but a prepared job whose times didn't change frees its files as before
  assert.deepEqual(videoToDelete({ sessionsByCourt, jobs: [A], stateOf: () => 'finished', mtimeOf: () => end, nowMs: end + 31 * 60_000,
    preparedOf: () => ({ ws: A.ws, we: A.we }), listed: new Map([['/r/court1/court1-20261122-200000.mkv', ['A']], ['/r/court1/court1-20261122-201000.mkv', ['A']]]) })
    .map((d) => d.name.slice(-10, -4)), ['200000', '201000']);
  // footage next to a match whose start the match log isn't sure of is kept for a person, even after a day
  const U = { ...A, kind: 'match', checks: ['the log started during this match, so its real start is earlier'] };
  const unsure = videoToDelete({ sessionsByCourt, jobs: [U, B], stateOf: (id) => (id === 'A' ? 'finished' : 'needed'), mtimeOf: () => end, nowMs: day });
  assert.deepEqual(unsure.map((d) => d.name.slice(-10, -4)), ['200000', '201000'], 'its own files still go once done');
  assert.match(unsure.held.at(-1).kind, /unsure times: kept 3 days/);
  assert.equal(unsure.held.at(-1).why, 'A');
  // ...for 3 days, not for good (the match log loses its connection often)
  const later = videoToDelete({ sessionsByCourt, jobs: [U, B], stateOf: (id) => (id === 'A' ? 'finished' : 'needed'), mtimeOf: () => end, nowMs: end + 3 * 24 * 3600_000 + 60_000 });
  assert.deepEqual(later.map((d) => d.name.slice(-10, -4)), ['200000', '201000', '203000']);
  assert.match(later.at(-1).why, /over 3 days ago \(next to A, whose times the match log isn't sure of\)/);
  // a match still open is reported as held
  assert.match(videoToDelete({ sessionsByCourt, jobs: [A], waiting: [{ court: 'court1', ws: t0, we: Infinity }], stateOf: () => 'finished', mtimeOf: () => end, nowMs: day }).held[0].kind, /still open/);
  // a file already deleted is not deleted again
  ss[0].files[0].gone = true;
  assert.deepEqual(del(), ['201000']);
  delete ss[0].files[0].gone;

  // what "finished with the video" means, from the job folder
  const jd = fs.mkdtempSync(path.join(tmp, 'job-'));
  const touch = (f, body = '') => fs.writeFileSync(path.join(jd, f), body);
  assert.equal(videoStateOf(jd), 'needed', 'not started');
  touch('DONE');
  assert.equal(videoStateOf(jd), 'needed', 'DONE without the step markers (an older run_job.py)');
  for (const s of ['median', 'people', 'tags']) touch(`.done-${s}`);
  assert.equal(videoStateOf(jd), 'needed', 'no page yet');
  touch('whos-who.html');
  assert.equal(videoStateOf(jd), 'finished');
  const nv = fs.mkdtempSync(path.join(tmp, 'job-'));
  const noVideo = (why) => { fs.writeFileSync(path.join(nv, 'NO-VIDEO'), why); return videoStateOf(nv); };
  assert.equal(noVideo('only 12 s of recording in 20:00–20:05\n'), 'none');
  assert.equal(noVideo('skipped on purpose (2026-11-24 15:40): not a match.\n'), 'none');
  assert.equal(noVideo('video deleted earlier: only 20 s left in 20:00–20:10; 580 s of it had already been deleted (see deleted-video.jsonl)\n'), 'none');
  assert.equal(noVideo('court1 is court X in the match log but Y in courts.json: fix whichever is wrong, then delete this file\n'), 'needed', 'meant to be fixed and run');
  assert.equal(noVideo('no court outline for court3 in courts.json\n'), 'needed');
  const fl = fs.mkdtempSync(path.join(tmp, 'job-'));
  fs.writeFileSync(path.join(fl, 'FAILED'), 'boom');
  assert.equal(videoStateOf(fl), 'needed', 'a failed job may be fixed and run again');

  // the files a prepared job reads, quoting undone
  const out = fs.mkdtempSync(path.join(tmp, 'out-'));
  fs.mkdirSync(path.join(out, 'j1'));
  fs.writeFileSync(path.join(out, 'j1', 'list.ffconcat'), `${concatFor("/r/it's", [{ name: 'court1-20261122-200000.mkv', startMs: t0, durS: 600 }], t0, t0 + 600_000).body}`);
  assert.deepEqual([...readListed(out)], [["/r/it's/court1-20261122-200000.mkv", ['j1']]]);
});

// ---- end to end with a fake job ------------------------------------------------
const root = path.join(tmp, 'root');
const rec = path.join(root, 'recordings', 'court1');
fs.mkdirSync(rec, { recursive: true });
fs.mkdirSync(path.join(root, 'matches'), { recursive: true });
fs.mkdirSync(path.join(root, 'stats'), { recursive: true });
const t1 = Math.floor(Date.now() / 1000) * 1000 - 40 * 60_000;
for (const k of [0, 1]) {
  execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc=size=320x240:rate=10', '-t', '60', '-c:v', 'libx264',
    '-preset', 'ultrafast', path.join(rec, `court1-${stamp(t1 + k * 60_000)}.mkv`)]);
}
fs.writeFileSync(path.join(root, 'matches', 'matches.json'), JSON.stringify([
  { court: 'court1', n: 1, startMs: t1 + 40_000, endMs: t1 + 110_000, red_team: 'A & B', blue_team: 'C & D', checks: [] },
]));
fs.writeFileSync(path.join(root, 'stats', 'courts.json'), JSON.stringify({ court1: { size: '320x240', poly: '0,0;320,0;320,240;0,240', court: '0,0,0,320,0,240,120' } }));
// "python" that drops -I and runs node; the fake job prints progress for ~6 s
const fakePy = path.join(tmp, 'fakepy.sh');
fs.writeFileSync(fakePy, `#!/bin/bash\nshift\nexec ${JSON.stringify(process.execPath)} "$@"\n`, { mode: 0o755 });
const fakeJob = path.join(tmp, 'fake_job.mjs');
fs.writeFileSync(fakeJob, `import fs from 'node:fs';
if (process.env.LEFTOVER) setInterval(() => {}, 1000); // stands in for a job left from a crash
const dir = process.argv[2];
if (process.env.LEFTOVER) await new Promise(() => {});
const j = JSON.parse(fs.readFileSync(dir + '/job.json', 'utf8'));
fs.writeFileSync(dir + '/seen.txt', fs.readFileSync(dir + '/list.ffconcat', 'utf8') + 'duration ' + j.duration_s + '\\n');
if (j.teams.includes('FAILME')) { console.error('boom'); process.exit(4); }
for (let p = 0; p <= 100; p += 10) { console.log('PROGRESS ' + p + ' people'); await new Promise((r) => setTimeout(r, 600)); }
fs.writeFileSync(dir + '/whos-who.html', 'page');
for (const s of ['median', 'people', 'tags']) fs.writeFileSync(dir + '/.done-' + s, '1 s');
`);
const startRunner = (extra = [], at = root) => {
  const p = spawn(process.execPath, [path.join(HERE, 'stats-runner.mjs'), '--root', at, '--python', fakePy, '--job-script', fakeJob,
    '--camera', 'court1=CAM1', '--free-for-s', '1', '--check-ms', '300', ...extra],
  { env: { ...process.env, CAM1: 'rtsp://u:p@10.9.9.8:554/cam' }, stdio: ['ignore', 'pipe', 'pipe'] });
  p.out = '';
  p.stdout.on('data', (d) => { p.out += d; });
  p.stderr.on('data', (d) => { p.out += d; });
  return p;
};
const hist = () => read(path.join(root, 'stats-out', 'history.txt'));
const jobId = `court1-${stamp(t1 + 40_000)}`;

test('works through a match while the box is free, freezes when a court goes live, then finishes', async () => {
  // a stats job left over from a crashed run (shows as "python3 <job script> <stats-out>/old") gets stopped at start;
  // a process that merely mentions the same paths (here a node one) is left alone
  const leftover = spawn('bash', ['-c', `exec -a python3 ${JSON.stringify(process.execPath)} ${fakeJob} ${path.join(root, 'stats-out', 'old')}`],
    { detached: true, stdio: 'ignore', env: { ...process.env, LEFTOVER: '1' } });
  const bystander = spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)', fakeJob, path.join(root, 'stats-out', 'old')], { detached: true, stdio: 'ignore' });
  await wait(500);
  const r = startRunner();
  try {
    await until(() => /left over/.test(hist()), 5000, 'leftover stopped');
    await until(() => procState(leftover.pid) === '' || /Z/.test(procState(leftover.pid)), 5000, 'leftover gone');
    assert.ok(procState(bystander.pid) !== '' && !/Z/.test(procState(bystander.pid)), 'a process that only mentions the paths was killed');
    await until(() => hist().includes(`${jobId} STARTED`), 10_000, 'job started');
    await until(() => read(path.join(root, 'stats-out', jobId, 'seen.txt')).includes('duration'), 5000, 'job read its video list');
    // next to the stats: the match as the log saw it, to recreate it on staging later (API-FLOW.md)
    const mrec = JSON.parse(read(path.join(root, 'stats-out', jobId, 'match.json')));
    assert.equal(mrec.match?.red_team, 'A & B');
    assert.equal(mrec.court, 'court1');
    assert.ok(Array.isArray(mrec.scoreboard_events));
    const seen = read(path.join(root, 'stats-out', jobId, 'seen.txt'));
    assert.match(seen, /court1-\d{8}-\d{6}\.mkv'\ninpoint 10\.00\nduration 50\.00\nfile '.*court1-\d{8}-\d{6}\.mkv'\noutpoint 50\.00\nduration 50\.00\nduration 100/, seen);
    // the list as written must have a length ffprobe can read (ffmpeg 6 on the box needs the duration lines)
    const listDur = Number(execFileSync('ffprobe', ['-v', 'error', '-f', 'concat', '-safe', '0', '-i', path.join(root, 'stats-out', jobId, 'list.ffconcat'),
      '-show_entries', 'format=duration', '-of', 'csv=p=0'], { encoding: 'utf8' }).trim());
    assert.ok(Math.abs(listDur - 100) < 1, `list length ${listDur}`);
    await until(() => /WORKING [1-9]\d?%/.test(read(path.join(root, 'stats-out', 'ledger.txt'))), 5000, 'progress in the ledger');
    // a stream starts on court1: the job freezes
    const s = fakeStreamer('10.9.9.8');
    try {
      await until(() => hist().includes(`${jobId} PAUSED`), 5000, 'paused');
      assert.match(hist(), /box BUSY: court1 live/);
      const workerPid = Number(execFileSync('pgrep', ['-f', `fake_job.mjs ${path.join(root, 'stats-out', jobId)}`], { encoding: 'utf8' }).trim().split('\n')[0]);
      assert.match(procState(workerPid), /T/, 'the job is frozen, not killed');
      // progress lines the job printed just before it froze can still be in the pipe: let them land first
      await wait(800);
      const pctBefore = read(path.join(root, 'stats-out', 'ledger.txt')).match(/PAUSED (\d+)%/)?.[1];
      await wait(1500);
      assert.equal(read(path.join(root, 'stats-out', 'ledger.txt')).match(/PAUSED (\d+)%/)?.[1], pctBefore, 'no progress while paused');
      assert.match(read(path.join(root, 'STATS.txt')), /BUSY since .*court1 live/);
      assert.ok(!hist().includes('SECRETKEY') && !hist().includes('u:p@'), 'no stream key or login in the history');
    } finally { s.kill('SIGKILL'); }
    await until(() => hist().includes(`${jobId} RESUMED`), 5000, 'resumed');
    await until(() => hist().includes(`${jobId} DONE`), 15_000, 'done');
    await until(() => new RegExp(`${jobId}\\s+DONE .*A & B vs C & D .*whos-who\\.html`).test(read(path.join(root, 'stats-out', 'ledger.txt'))), 3000, 'DONE in the ledger');
    await until(() => /done 1/.test(read(path.join(root, 'STATS.txt'))), 3000, 'done in STATS.txt');
    // without --delete-video-when-done the video stays
    assert.equal(fs.readdirSync(rec).filter((f) => f.endsWith('.mkv')).length, 2, 'video deleted without --delete-video-when-done');
    assert.match(read(path.join(root, 'STATS.txt')), /Video: never deleted/);
    // resource use: a row per minute while the job exists (the first one at once), a summary when it ends
    const res = read(path.join(root, 'stats-out', 'resources.csv'));
    assert.match(res, /^time,job,state,step,pct,job_cpu_cores,job_mem_mb,job_processes,box_cpu_busy_pct,load1,temp_c,mem_available_gb,disk_free_gb\n/);
    assert.match(res, new RegExp(`\\n[^\\n]+,${jobId},WORKING,`));
    assert.match(hist(), new RegExp(`${jobId} DONE in .*working .*paused .*peak memory \\d+ MB`));
    assert.match(read(path.join(root, 'stats-out', jobId, 'resources.txt')), /peak memory \d+ MB/);
  } finally {
    r.kill('SIGTERM');
    await new Promise((res) => r.on('exit', res));
    try { process.kill(-leftover.pid, 'SIGKILL'); } catch { /* gone */ }
    try { process.kill(-bystander.pid, 'SIGKILL'); } catch { /* gone */ }
  }
  assert.match(hist(), /stats runner stopped \(SIGTERM\)/);
  assert.ok(!fs.existsSync(path.join(root, 'stats-out', '.runner.pid')), 'lock left behind');
});

test('a failing job is marked FAILED with its reason, and stopping mid-job stops the job too', async () => {
  const ms = JSON.parse(read(path.join(root, 'matches', 'matches.json')));
  ms.push({ court: 'court1', n: 2, startMs: t1 + 115_000, endMs: t1 + 119_000 + 60_000, red_team: 'FAILME', blue_team: 'X', checks: [] });
  fs.writeFileSync(path.join(root, 'matches', 'matches.json'), JSON.stringify(ms));
  const r = startRunner();
  try {
    const failId = `court1-${stamp(t1 + 115_000)}`;
    // under 60 s of video for match 2 -> skipped as NO VIDEO, not FAILED
    await until(() => hist().includes(`${failId} skipped: only`), 10_000, 'short match skipped');
    assert.match(read(path.join(root, 'stats-out', 'ledger.txt')), new RegExp(`${failId}\\s+NO VIDEO`));
  } finally {
    r.kill('SIGTERM');
    await new Promise((res) => r.on('exit', res));
  }
  // now a long enough failing match
  ms[1].endMs = t1 + 119_000 + 0; ms[1].startMs = t1 + 30_000; ms[1].n = 3;
  ms[0].n = 9; ms[0].startMs = t1 + 100_000; ms[0].endMs = t1 + 101_000; // old match out of the way (kept DONE)
  fs.writeFileSync(path.join(root, 'matches', 'matches.json'), JSON.stringify([ms[1]]));
  const r2 = startRunner();
  try {
    const id = `court1-${stamp(t1 + 30_000)}`;
    await until(() => hist().includes(`${id} FAILED`), 10_000, 'failed');
    assert.match(hist(), new RegExp(`${id} FAILED \\(exit 4 in step`));
    // one more try, never more: the first failure is kept in FAILED-1
    await until(() => (hist().match(new RegExp(`${id} FAILED`, 'g')) ?? []).length === 2, 10_000, 'second failure');
    assert.match(hist(), new RegExp(`${id}: trying once more`));
    assert.match(read(path.join(root, 'stats-out', id, 'FAILED-1')), /boom/);
    assert.ok(fs.existsSync(path.join(root, 'stats-out', id, '.retried')));
    await wait(2000);
    assert.equal((hist().match(new RegExp(`${id} FAILED`, 'g')) ?? []).length, 2, 'retried more than once');
    assert.match(read(path.join(root, 'stats-out', id, 'FAILED')), /boom/);
  } finally {
    r2.kill('SIGTERM');
    await new Promise((res) => r2.on('exit', res));
  }
});

test('a match is refused when the match log and courts.json give its court different backend ids', async () => {
  // a relabel that changed only one of the two would otherwise send one court's stats under the other's id
  const courtsFile = path.join(root, 'stats', 'courts.json');
  const before = read(courtsFile);
  fs.writeFileSync(courtsFile, JSON.stringify({ court1: { ...JSON.parse(before).court1, court_id: 'id-in-courts-json' } }));
  fs.writeFileSync(path.join(root, 'matches', 'matches.json'), JSON.stringify([
    { court: 'court1', court_id: 'id-in-match-log', n: 4, startMs: t1 + 20_000, endMs: t1 + 110_000, red_team: 'P', blue_team: 'Q', checks: [] },
  ]));
  const id = `court1-${stamp(t1 + 20_000)}`;
  const r = startRunner();
  try {
    await until(() => hist().includes(`${id} skipped: court1 is court id-in-match-log in the match log but id-in-courts-json in`), 10_000, 'clash refused');
    assert.ok(!fs.existsSync(path.join(root, 'stats-out', id, 'job.json')), 'a job was made anyway');
    await until(() => new RegExp(`${id}\\s+NO VIDEO`).test(read(path.join(root, 'stats-out', 'ledger.txt'))), 3000, 'NO VIDEO in the ledger');
  } finally {
    r.kill('SIGTERM');
    await new Promise((res) => r.on('exit', res));
    fs.writeFileSync(courtsFile, before);
  }
});

test('with --delete-video-when-done the video of a match goes once its stats are done, and the plan stays the same', async () => {
  // 3 one-minute files, 40 minutes old; the match reads files 1-2, no job reads file 3 (after the match)
  const r2 = path.join(tmp, 'root2');
  const rc = path.join(r2, 'recordings', 'court1');
  fs.mkdirSync(rc, { recursive: true });
  fs.mkdirSync(path.join(r2, 'matches'), { recursive: true });
  fs.mkdirSync(path.join(r2, 'stats'), { recursive: true });
  fs.copyFileSync(path.join(root, 'stats', 'courts.json'), path.join(r2, 'stats', 'courts.json'));
  const t2 = Math.floor(Date.now() / 1000) * 1000 - 40 * 60_000;
  const names = [0, 1, 2].map((k) => `court1-${stamp(t2 + k * 60_000)}.mkv`);
  for (const [k, n] of names.entries()) {
    fs.copyFileSync(path.join(rec, fs.readdirSync(rec).filter((f) => f.endsWith('.mkv')).sort()[0]), path.join(rc, n));
    const at = new Date(t2 + (k + 1) * 60_000);
    fs.utimesSync(path.join(rc, n), at, at); // last written when it ended, like the recorder's
  }
  fs.writeFileSync(path.join(r2, 'matches', 'matches.json'), JSON.stringify([
    { court: 'court1', n: 1, startMs: t2 + 70_000, endMs: t2 + 110_000, red_team: 'G & H', blue_team: 'I & J', checks: [] },
  ]));
  const id = `court1-${stamp(t2 + 70_000)}`;
  const h2 = () => read(path.join(r2, 'stats-out', 'history.txt'));
  const left = () => fs.readdirSync(rc).filter((f) => f.endsWith('.mkv')).sort();
  const r = startRunner(['--delete-video-when-done'], r2);
  try {
    await until(() => h2().includes(`${id} STARTED`), 10_000, 'job started');
    assert.deepEqual(left(), names, 'deleted while the job still reads it');
    await until(() => h2().includes(`${id} DONE`), 15_000, 'done');
    await until(() => left().length === 1, 10_000, 'files 1-2 deleted');
    assert.deepEqual(left(), [names[2]], 'the file no job reads stays for a day');
    assert.match(h2(), new RegExp(`deleted video court1/${names[0]} \\([\\d.]+ GB\\): stats done \\(${id}\\)`));
    const notes = read(path.join(r2, 'stats-out', 'deleted-video.jsonl')).trim().split('\n').map((l) => JSON.parse(l));
    assert.deepEqual(notes.map((g) => g.name), names.slice(0, 2));
    assert.ok(notes.every((g) => g.durS > 59 && g.bytes > 0 && g.startMs > 0));
    await until(() => /Video: deleted once its stats are done\. So far 2 files/.test(read(path.join(r2, 'STATS.txt'))), 5000, 'count on the board');
  } finally {
    r.kill('SIGTERM');
    await new Promise((res) => r.on('exit', res));
  }
  // a fresh start reads the notes: the recording is still one piece touching the match, so no
  // new whole-recording job appears for file 3, and the match stays DONE
  const again = startRunner(['--delete-video-when-done'], r2);
  try {
    await until(() => /So far 2 files/.test(read(path.join(r2, 'STATS.txt'))) && (h2().match(/stats runner started/g) ?? []).length === 2, 10_000, 'second start');
    await wait(2500);
    assert.ok(!/new job court1-\d{8}-\d{6}-rec/.test(h2()), `a whole-recording job appeared: ${h2()}`);
    assert.match(read(path.join(r2, 'stats-out', 'ledger.txt')), new RegExp(`${id}\\s+DONE`));
    assert.deepEqual(left(), [names[2]]);
  } finally {
    again.kill('SIGTERM');
    await new Promise((res) => again.on('exit', res));
  }
  // a new match whose time covers deleted video (here 30 s of file 2) says so, works on the rest,
  // and its own file goes once it is done
  const ms = JSON.parse(read(path.join(r2, 'matches', 'matches.json')));
  ms.push({ court: 'court1', n: 2, startMs: t2 + 120_000, endMs: t2 + 180_000, red_team: 'K & L', blue_team: 'M & N', checks: [] });
  fs.writeFileSync(path.join(r2, 'matches', 'matches.json'), JSON.stringify(ms));
  const id2 = `court1-${stamp(t2 + 120_000)}`;
  const third = startRunner(['--delete-video-when-done'], r2);
  try {
    await until(() => h2().includes(`${id2}: 30 s of this time had already been deleted`), 15_000, 'deleted-video warning');
    assert.ok(JSON.parse(read(path.join(r2, 'stats-out', id2, 'job.json'))).checks.some((c) => /already been deleted/.test(c)));
    await until(() => h2().includes(`${id2} DONE`), 15_000, 'second match done');
    await until(() => left().length === 0, 10_000, 'file 3 deleted');
    assert.match(h2(), new RegExp(`deleted video court1/${names[2]} .*stats done \\(${id2}\\)`));
  } finally {
    third.kill('SIGTERM');
    await new Promise((res) => third.on('exit', res));
  }
});

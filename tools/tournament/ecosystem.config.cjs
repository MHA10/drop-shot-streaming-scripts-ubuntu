// pm2 definitions for the tournament recorder and match log (Hello Padel, 2026-11-22).
//
// Install on the box (as the box user, NOT inside the streamer's folder):
//   mkdir -p ~/dropshot-tournament && copy recorder.mjs, match-log.mjs and this file there
//   create ~/dropshot-tournament/cameras.env (chmod 600, never in git):
//     CAM_URL_COURT1=rtsp://<login>@192.168.0.111:554/cam/realmonitor?channel=1&subtype=0
//     CAM_URL_COURT2=rtsp://<login>@192.168.0.112:554/cam/realmonitor?channel=1&subtype=0
//   cd ~/dropshot-tournament && pm2 start ecosystem.config.cjs
//   Stats (ds-stats) also needs, in ~/dropshot-tournament: stats-runner.mjs, stats/ (all
//   of stats/*.py, people-template.html, courts.json, models/yolo11s.pt and
//   models/torch/hub/checkpoints/resnet50-11ad3fa6.pth; copy the .py files together: the
//   group step needs matching copies of piece_numbers.py, team_shape.py and player_stats.py,
//   and without them the match fails) and stats-venv/ (python with
//   torch 2.8.0 CPU, torchvision 0.23.0, ultralytics 8.4.178, scipy 1.13.1, numpy 1.26.4;
//   the box has no pip, so pip was put in the venv from its PyPI wheel).
//   Look here first: cat ~/dropshot-tournament/STATUS.txt (rewritten every 10 s)
//   and for stats: cat ~/dropshot-tournament/STATS.txt
//   Details: recordings/ledger-history.txt, recordings/health.csv, recordings/<court>/ffmpeg.log,
//            matches/history.txt, matches/matches.txt; pm2 logs ds-recorder / ds-match-log
// Recording only runs while a court is live (--only-while-live): its stream is on, or
// the match log says a match is being played there. It stops 15 minutes after neither
// is true, so an internet drop mid-match does not stop the local recording.
// Off switch (the live stream and reels keep going):
//   pm2 stop ds-recorder ds-match-log ds-stats
//   and to keep them off after a reboot too: touch ~/dropshot-tournament/NO-AUTOSTART
//   (or remove the @reboot line from the crontab, below)
// No `pm2 save` on purpose: it would also rewrite how the box restores Hassan's
// processes after a reboot. Instead the box user's crontab runs start-after-boot.sh at
// boot (2 minutes later, after pm2's own restore), which starts any of these three that
// isn't in pm2 and leaves running ones alone:
//   @reboot /home/hello-padel/dropshot-tournament/start-after-boot.sh >> /home/hello-padel/dropshot-tournament/boot-start.log 2>&1
// (added 2026-11-23 after a power cut left them off for 3.5 hours)
//
// Courts: court1/court2 here = "Court 1"/"Court 2" in the owner portal and on Hassan's
// stream pages (checked 2026-11-24 with the venue: the Court 2 stream's court id is a7139753,
// and Court 1's board sends 1ffe7135). A label lives in three places that must change together:
// its camera in ~/dropshot-tournament/cameras.env, its court id in BOTH ds-match-log's --court
// below and stats/courts.json (court_id), and its outline and painted lines in stats/courts.json
// (poly, court, lines_y: measured on that camera's picture). Stats are sent under the court id, so a camera paired with the other
// court's id would put one court's players on the other court's page. (ds-stats refuses a
// match whose two court ids disagree.)
//   court1 = 1ffe7135-b170-49f4-a433-6218d88c07d0  camera 192.168.0.111
//   court2 = a7139753-436c-4a37-8b54-292606e1eba4  camera 192.168.0.112
// (Until 2026-11-24 15:38 the labels were the other way round: court1 = .112 / a7139753. Data
// recorded before then is in ~/dropshot-tournament/archive-old-labels-2026-11-24/.)
const HOME = process.env.HOME;
const DIR = `${HOME}/dropshot-tournament`;

module.exports = {
  apps: [
    {
      name: 'ds-recorder',
      script: `${DIR}/recorder.mjs`,
      cwd: DIR,
      args: ['--env-file', `${DIR}/cameras.env`,
        '--camera', 'court1=CAM_URL_COURT1', '--camera', 'court2=CAM_URL_COURT2',
        // 20, not 15: stats keep working down to 15 GB and free video as they finish; the recorder
        // must stop first or it starves them (stats-runner.mjs MIN_FREE_GB, 2026-11-29).
        '--out', `${DIR}/recordings`, '--min-free-gb', '20', '--only-while-live',
        '--status', `${DIR}/STATUS.txt`, '--match-status', `${DIR}/matches/status.json`],
      autorestart: true,
      restart_delay: 5000,
      kill_timeout: 15000, // time for ffmpeg to finish its file after "q"
      max_memory_restart: '300M',
      time: true,
    },
    {
      name: 'ds-match-log',
      script: `${DIR}/match-log.mjs`,
      cwd: DIR,
      args: ['--env-file', `${HOME}/Documents/drop-shot-streaming-scripts-ubuntu/.env`,
        '--court', 'court1=1ffe7135-b170-49f4-a433-6218d88c07d0',
        '--court', 'court2=a7139753-436c-4a37-8b54-292606e1eba4',
        '--out', `${DIR}/matches`],
      autorestart: true,
      restart_delay: 5000,
      max_memory_restart: '200M',
      time: true,
    },
    {
      // Player stats per match, only while the box is free (no court live, no match
      // being played, no reel being made, for 5 minutes). Freezes its work the moment a
      // court goes live. Look here first: cat ~/dropshot-tournament/STATS.txt
      name: 'ds-stats',
      script: `${DIR}/stats-runner.mjs`,
      cwd: DIR,
      args: ['--root', DIR, '--env-file', `${DIR}/cameras.env`,
        '--camera', 'court1=CAM_URL_COURT1', '--camera', 'court2=CAM_URL_COURT2',
        '--ground-env', `${HOME}/Documents/drop-shot-streaming-scripts-ubuntu/.env`,
        // Hamza 2026-11-29: delete each recording once every stats job reading it is done
        // (rules in stats-runner.mjs; log in stats-out/deleted-video.jsonl).
        '--delete-video-when-done'],
      autorestart: true,
      restart_delay: 5000,
      kill_timeout: 8000, // time to stop the running job (it carries on from its last step later)
      max_memory_restart: '200M', // the runner only; the job itself is a separate python process
      time: true,
    },
  ],
};

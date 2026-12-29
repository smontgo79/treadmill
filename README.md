# Phone app (iPhone, Bluefy)

Runs your Garmin workouts on the Paragon X straight from the phone. No laptop needed during a run.

## What you need
- iPhone with the free **Bluefy** app (Safari cannot do Bluetooth).
- This `web` folder hosted at an **https** address (Bluetooth is blocked on plain http).
- A `plans.json` file made on your laptop (step 3).

## 1. Host the folder (GitHub Pages, free)
1. Sign in at github.com. Click **New repository**. Name it `treadmill`. Choose **Public**. Click **Create repository**.
2. Click **uploading an existing file**. Drag in everything inside the `web` folder (index.html, app.js, ble.js, ftms.js, runner.js, style.css, package.json, sample-plans.json). Click **Commit changes**.
3. Click **Settings**, then **Pages**. Under Branch choose **main** and **/ (root)**. Click **Save**.
4. After about a minute the page shows your address: `https://YOURNAME.github.io/treadmill/`.

Do not upload `plans.json` or your `workouts` folder. The repository is public and the app does not need them there.

## 2. Open it on the phone
1. Install **Bluefy** from the App Store.
2. In Bluefy, open your address. Bookmark it.

## 3. Get your workouts onto the phone
On the laptop, in PowerShell in the project folder:

    .venv\Scripts\python -m bridge export          # only when you add or change Garmin workouts
    .venv\Scripts\python -m bridge bundle          # creates plans.json from the workouts folder

Send `plans.json` to the phone (AirDrop, email to yourself, or save it to iCloud Drive). In the app tap **Import plans.json** and pick it. The app remembers it, so you only repeat this when workouts change.

## 4. First run on the real treadmill
1. Import `sample-plans.json` (in this folder) and choose **smoke_test** (60 seconds, 3.6 then 4.5 km/h).
2. Stand on the side rails. Clip the safety key to you. Wake the console (press any key, clear any LUBE message).
3. Tick both boxes, tap **Connect and start**, and pick **Paragon X F2CE** in the Bluetooth list.
4. Watch it: 10 second countdown, belt starts, speed climbs 1 km/h per second.
5. Only after that works, try **system_test_3min**, then a real workout.

## Rules while running
- Keep Bluefy open and the screen on. In iPhone Settings, Display & Brightness, set Auto-Lock to **Never** for the workout. If the phone locks, commands stop and the app records a "frozen" note when you return.
- STOP is the big red button. The console STOP and the safety key always work too.
- If Bluetooth drops, the belt can keep running at its last speed. Stop it on the console.
- The 20 km/h cap is adjustable on the first screen.

## Tests (optional, on the laptop)
    node --test web-tests/unit.test.mjs
    python web-tests/browser_test.py     # needs: pip install playwright; playwright install chromium

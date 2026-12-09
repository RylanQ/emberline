# Emberline user guide

Emberline drives your AlgoLaser Pixi over **Wi-Fi** or **USB**, or saves G-code for the **microSD card**. It runs on macOS and Windows.

## Features

**Designs**
- **Library**: point it at the folder with your design packs; searchable list with thumbnails, filters and favourites (★).
- **Opens** SVG, PDF, AI (PDF-compatible), DXF, PNG, JPG, BMP, WebP and GIF. (EPS isn't supported yet.)
- **Text** (*Add text* or press T): 13 free fonts including a calligraphic script (Chorus), multi-line, letter height in mm, spacing, alignment, filled or outline letters, and **curved text** (arch or smile) for baubles.

**Sheets of several designs**
- When a file holds several separate designs (like a sheet of 45 bears), the app asks what to do:
  - **Pick designs…**: tick the ones you want; they come in at their original size (or shrunk equally so they all fit) and are arranged on the material.
  - **Split all**: every design becomes its own piece where it is, ready to select, move or delete.
  - **Keep as one**.
- Any time later: **Break apart**, **Group**, **Keep only these** (removes everything not selected) and **Pack** (arranges the selection neatly on the material).

**Editing**
- Select with a click, Shift-click to add, or drag a box around things. Drag to move, drag a corner to resize.
- Duplicate (⌘D), copy/paste (⌘C/⌘V), **grid copies** (rows × columns, or “fit as many as possible”), align, rotate 90°, mirror.
- **Outline…** adds a cut line a set distance around a design (great for ornaments and tags). **Weld** merges overlapping shapes, e.g. joined-up script lettering, into one cut path.
- Undo/redo (⌘Z / ⇧⌘Z). Trackpad: two-finger scroll pans, pinch zooms. Space + drag also pans.

**Colours, materials and photos**
- Colour layers: each colour → *Fill engrave*, *Line engrave*, *Cut* or *Ignore*, by exact colour or nearest match. Presets save which colour does what.
- **Materials**: plywood/basswood, card, dark acrylic, black-painted glass and anodised metal business cards. Choosing one fills in power and speed; *Save layers to material* remembers your own tested numbers. The material's size and position show on the bed and you're warned if a design hangs off it.
- **Photos**: greyscale or dithered (Floyd–Steinberg, Jarvis, Stucki, Atkinson, ordered) with brightness, contrast, gamma and invert. The bed shows exactly how it will burn.

**Acrylic**
- Use the *Acrylic 3 mm (black or dark, opaque)* material. A blue diode laser only works on dark, opaque acrylic; black is best.
- Clear, white, mirrored and blue acrylic won't mark or cut: the beam passes straight through or bounces off.
- Peel the protective film off the top first and ventilate well. Cutting 3 mm is slow; run the *cut-through* calibration test to find the passes your sheet needs.

**Job preview** (Preview, above the bed, or *▶ Preview job* in the Job box)
- Shows the path the laser will take. Press play to watch the job run in order: the faint lines are still to come, the dark ones have burned, and the dot is the laser head (orange while burning, white while moving with the laser off).
- Drag the slider to jump to any moment. The clock ends on the estimated time, and the line underneath says what the laser is doing: which step, the power and the speed.
- Choose how fast it plays: the whole job in about 20 seconds, real speed, or 10× / 60×.
- Use it to check where the job starts, that engraving happens before cutting, and that nothing is set to the wrong action.

**Quality and darkness** (Job box, bottom right)
- **Quality**: Draft · Fast · Normal · Fine · Best. Faster settings raise power to match, so the darkness stays about the same; Best is slower and crisper. Doesn't change cuts.
- **Darkness**: −50% to +50% for the whole job when a result was a bit too light or dark. Doesn't change cuts. Double-click either slider to reset it.

**Calibration** (Calibrate tab)
- Tests: engraving squares (power × speed), line engraving, cut-through (passes × speed) and photo shades (where marking starts and stops getting darker).
- You set the test size and where it goes on the material (centre or a corner, so several tests fit on one piece). Columns and rows are labelled with the power and speed.
- **Quick**: tap the best square and save. **Full**: rate every square (too light / good / too dark / burnt); the app picks the fastest good one, and keeps the whole test so you can look back or re-pick later.
- Saving puts the numbers into the material, and into any layers on the bed that use that mode.

**Laser dot** (lining things up)
- **Frame** has three options next to it: *Laser off*, *Laser dot* (traces the outline once with the laser at its lowest visible power) and *Keep tracing (dot)* (goes round and round for up to 2 minutes so you can nudge the material into place; press Stop when it's right).
- When you stop a frame part-way, the head drives back to where it started, so the start point doesn't move (this matters most in rotary mode).
- **Machine tab → Laser dot** turns the dot on where the head is, for aiming. It switches itself off after 2 minutes, and can never go above 3% power. Set the dot's brightness in Settings → *Laser dot power* (default 1%).
- Even at low power, don't look into the beam: watch through the orange lid.

**Rotary (ARR roller)**
- In AlgoOS set Working Mode to **ARR Horizontal** (bottle lies left–right) or **ARR Vertical** (bottle lies front–back). When you connect, Emberline reads the Pixi's settings and switches to the same mode automatically. If they don't match, it won't send a job.
- The **Rotary** panel: object diameter, an optional *narrower at engraving* diameter for tapered glasses, where the laser starts (lower-left or centre of the design), *Mirror rotation* (on by default for Horizontal, which is what the ARR needs to burn text the right way round), and the roller settings (15.6 mm roller, 39.82 mm per turn: AlgoLaser's ARR values).
- The bed shows the object's **unrolled surface** (one side is the circumference). The red cross shows the point of the design that goes under the laser.
- Jobs start **wherever the laser is pointing** (use Laser dot to aim). Homing is off in ARR mode, so the Home button is hidden; Home works as normal in flat (XYZ) mode.
- Fills and photos run along the bottle and step the rotation between lines, and spinning is speed-limited so heavy bottles don't slip.
- **Calibrate tab → Rotary checks**: *Spin* (one roller turn and back), *Ruler* (burns 40 mm around the object; type what you measure and the scale corrects itself) and *Direction* (burns an F and an arrow; one click fixes mirroring).
- Different diameters don't need recalibrating: with a roller, only the roller size affects scaling. Straight-sided items are easiest; for tapered ones use *narrower at engraving* and level the object so the top is flat.

**Running jobs**
- Wi-Fi or USB, or save G-code for the microSD card. Frame (laser off), Start with a safety checklist, Pause/Resume, **Stop** (or Esc).
- **Stop** first lets the head come to rest, then clears the job, so the Pixi never loses track of where it is. Stopped frames and rotary jobs return the head to their start point.
- The app releases the Pixi's lid-safety hold automatically when a job starts.
- **Time estimates learn**: after each finished job the app compares its estimate with the real time and tunes itself (Settings shows the current tuning).
- Everything is remembered between sessions.

## Connecting to the Pixi

**Over Wi-Fi (recommended)**
1. On the Pixi's screen, connect it to your Wi-Fi in AlgoOS and note the **IP address** it shows.
2. In AlgoOS go to **Setting → UsbSerial → Telnet → Save**. This switches it to accept jobs over the network.
3. In Emberline: **Machine** tab → **Wi-Fi** → type the IP → port `23` → **Connect**.

**Over USB**
1. In AlgoOS make sure the setting is **UsbSerial** (not Telnet).
2. Plug in the USB-C cable. **Machine** tab → **USB** → pick the port (usually `cu.usbmodem…` or `cu.usbserial…`) → **Connect**.

When it connects, the app reads the Pixi's firmware settings automatically. If it warns that **laser mode is off**, read the warning before running anything.

## Your first real test (please do this in order)

1. Import a small, simple design and place it in the middle of the bed.
2. **Frame** with the lid closed: the head traces the outline with the laser **off**. Check that it moves where you expect.
   - If the outline appears upside-down or mirrored compared to the screen, go to Settings and change **Machine origin** to *Back-left*, then frame again.
3. Put scrap card or wood in, set every layer to **10% power**, and run it. Check the position and that the burn looks sensible.
4. Only then run real jobs at normal settings.

The default powers and speeds are conservative starting points, not tested values for your materials. Calibration tests (stage 3) will replace them with numbers from your own machine.

## Sending files on the microSD card instead

Press **Save G-code (for SD card)**, copy the `.gcode` file to the card, and run it from the Pixi's screen.

## Your data

Settings, presets, materials, calibration results and the last project are kept in your user folder, separate from the app, so updating or reinstalling never loses them:

- macOS: `~/Library/Application Support/Emberline/data`
- Windows: `%APPDATA%\Emberline\data`

**File → Show Data Folder** opens it. The first time Emberline starts, it copies your settings from Pixi Studio (the app's earlier name) if it finds them; the old folder is left as it was.

## Trying it without the laser

The source code includes a pretend laser for testing: `npm run sim`, then connect over Wi-Fi to `127.0.0.1`, port `2323`.

## Troubleshooting

- **"No answer from …"**: check the IP address, that the Mac and the Pixi are on the same Wi-Fi network, and that AlgoOS is set to Telnet. Only one program can be connected at a time, so close the Algolaser app or anything else that's connected.
- **No USB ports listed**: try another cable (some USB-C cables only charge), set AlgoOS back to UsbSerial, then press Refresh.
- **The design comes in at the wrong size**: some programs save SVGs at 72 pixels per inch rather than 96. Change *SVG pixel size* in Settings, or just type the size you want.
- **Text from a design file is missing**: convert text to outlines in your design program before saving, or retype it with *Add text*.
- **Machine shows Alarm**: check the lid is closed and the job is inside the work area, then press **Unlock**.


## Disclaimer

Emberline is provided “as is”, without warranty of any kind, and you use it at your own risk. Its authors accept no liability for any damage, injury, fire or loss arising from its use. Lasers are dangerous: never leave one running unattended, and always follow your machine's safety instructions. The power and speed values in the app are starting points only. Emberline is not affiliated with or endorsed by AlgoLaser.

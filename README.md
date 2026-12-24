# KDE Connect for HubDeck

A [HubDeck](https://github.com/Przemotar/hubdeck) plugin that puts your phone on the deck, through
[KDE Connect](https://kdeconnect.kde.org/) on Linux: ring it, see its battery, calls and
notifications, send a text, and use the round dial as a clock, a weather screen and a message
reader.

![The dial's screens: the clock, the weather's skies and its hours and days, picking a place, the phone, a message, a call, and the volume ring](docs/dial.png)

## Contents

- [Install](#install)
- [What you need](#what-you-need)
- [Tested on](#tested-on)
- [The keys](#the-keys)
- [The Phone dial](#the-phone-dial)
- [Limits](#limits)
- [If something doesn't work](#if-something-doesnt-work)
- [Privacy](#privacy)
- [Development](#development)

## Install

Clone this repository into HubDeck's plugins folder and restart HubDeck:

```bash
git clone https://github.com/CatJak/hubdeck-kdeconnect ~/.local/share/dev.hubdeck.app/plugins/kdeconnect
```

The actions then appear under "What should it do?", in a group called **KDE Connect**.

To update, pull and restart HubDeck:

```bash
git -C ~/.local/share/dev.hubdeck.app/plugins/kdeconnect pull
```

## What you need

- **HubDeck 0.2.5 or later.** It was made for 0.2.5 and follows what changed for plugins up to
  1.0.0; see [Tested on](#tested-on) for what has been tried.
- **KDE Connect** on the computer, with the phone paired and connected. Made for KDE Plasma; it
  only needs the KDE Connect daemon, so it may work on other desktops too.
- **The KDE Connect app on the phone**, with the permissions for what you use: notifications
  (Phone notifications, the dial's messages), phone (Incoming calls) and SMS (Send a text).
- **Node 22 or later** (`sudo dnf install nodejs` on Fedora). No npm packages are needed to run
  the plugin.
- **ffmpeg**, only for a video as the dial's background picture. Without it everything else
  works, and the dial says that a video needs it.
- **systemd's `busctl` and `loginctl`**, which Fedora and most distributions already have.
  `loginctl` is only used by away mode, to lock the screen.
- **PipeWire's `wpctl`**, for the dial's computer volume.
- **Python 3 and access to `/dev/uinput`**, only for scrolling with the dial. Fedora has Python 3;
  HubDeck's udev rule (`70-masterhub.rules`, the one its own hotkeys and scrolling need) gives
  the access. Without them the dial says it can't scroll.
- **Internet access**, for the dial's weather only.

## Tested on

The plugin has been tested on one computer only: Fedora 45 with KDE Plasma 6.8.4, HubDeck 0.2.5
and ffmpeg 9.0.2. No other distribution, desktop or HubDeck version has been tried.

The plugin's own tests (`npm test`) run it against stand-ins for HubDeck and KDE Connect. They
show that the plugin does what it is meant to do, not that it works on your system.

Version 0.9.2 was also run against KDE Connect itself, on Ubuntu without a desktop, with a
program in the phone's place: 23.08.5, 25.12.3, 26.08.3, 26.12.0 and the development version of
December 2026. Notifications, chats, calls, media, texts, the clipboard, reconnecting and quitting
KDE Connect worked with each. No real phone took part in that.

### A video behind the clock for 90 minutes (0.8.0)

A 22-second MP4 of 1280 x 720 played behind the clock for 90 minutes on that computer. The
figures are from the debug log's `memory:` lines.

| | After 10 minutes | After 90 minutes |
| --- | --- | --- |
| The plugin's memory | 141 MB | 145 MB |
| HubDeck's own memory | 351 MB | 352 MB |
| The other programs HubDeck started | 810 MB | 821 MB |
| The plugin's share of a processor core | 1.0% | 1.1% |
| HubDeck's share of a processor core | 9.9% | 3.0% |

- ffmpeg read the video in about 2 seconds.
- About 6,200 pictures went to HubDeck every ten minutes, about 33 KB each.
- HubDeck's processor share was about 10% for the first hour and 3 to 4% after; why it fell is
  not known.
- Not known: what the other programs HubDeck started are, and whether a video adds to their
  memory. No run longer than 90 minutes has been measured.

## The keys

| Action | What it does |
|---|---|
| **Ring my phone** | Press to make the phone ring, even on silent. |
| **Phone battery** | Shows the charge, and "Charging" while plugged in. Turns on (red) when the charge drops to the level you set or below and the phone isn't charging. |
| **Incoming calls** | Flashes with the caller's name while the phone rings. A missed call stays on the key until you press it. |
| **Send clipboard to phone** | Press to put the text you copied on the computer onto the phone's clipboard. Text only: KDE Connect gives a phone no pictures or files this way, and the key then says so. |
| **Phone notifications** | Shows how many notifications the phone has and the newest one that can be dismissed. Press to dismiss the one shown. One that came just as you pressed is only shown; press again to dismiss it. Set "Only from this app" to e.g. `Messages` for an unread-texts key. |
| **Phone media** | Shows what plays on the phone and is on while it plays. Press to play/pause (or skip). On a knob or the dial, turning sets the phone's media volume or skips tracks. The volume needs a player open on the phone; without one the key says so. |
| **Away mode** | Press to turn it on or off. While on, when the phone is out of reach for a while (30 seconds by default from when KDE Connect notices, so a Wi-Fi dropout doesn't count), HubDeck switches to a profile you name and locks the screen; when the phone is back, it switches back to the profile you were on. It stays on across restarts and works while its key is on another page. The settings that count are those of the key that turned it on. |
| **Send a text** | Sends a fixed SMS, like "On my way", to one number. Press once to arm it ("Press again to send"), again within 3 seconds to send. The number can be written with spaces, dashes and brackets, but it must be one number. "Sent to phone" means that KDE Connect took it for the phone: it doesn't say whether the text went out from there. |

Every action has a **Phone** setting: the phone's name as KDE Connect shows it, or blank for the
first connected phone, or a tablet when there is none. A computer paired with KDE Connect is used
only when you type its name.

## The Phone dial

Put **Phone dial** on the dial. It draws the whole round screen.

### Faces

While nothing is happening the dial shows a face: the **clock**, the **weather**, or the
**phone**'s battery and signal. A badge shows how many messages are waiting.

### Turning and pressing

| | Clock and phone faces | Weather face |
|---|---|---|
| **Turn** | The job you pick: the computer's volume, the phone's media volume, switching faces, going through messages, scrolling the window under the mouse, or nothing. | Goes through the next 24 hours (or does the dial's usual job, if you prefer). |
| **Press** | The job you pick: next face, play/pause, ring the phone, or nothing. | Shows today, tomorrow and the next three days, then the next face. It can instead open the forecast page, refresh, or do the dial's usual job. |

If messages are waiting, a press shows them first, on any face, unless the weather face is asking
"Which place?".

Scrolling works as HubDeck's own Scroll does: up and down or left and right, one to ten wheel
clicks per detent, clockwise up (or right), or the other way round if you prefer, as people pick
natural scrolling on a touchpad or not. It sends real mouse-wheel clicks through a virtual
mouse named "KDE Connect dial scroll", which is there from the first turn that scrolls until the
plugin ends, and never moves the pointer or clicks.

HubDeck's "Swap turning and turning while pressed" works with the dial: a turn is a turn, not a
press.

### Messages and calls

- **A new message** from the phone takes the screen with its app, sender and text. Turn to go
  through all of them; press to dismiss the one shown, on the phone too. A thin ring shows the
  time left before the face comes back (10 seconds by default). Of a chat, the newest message is
  always in view. A message that changes is shown again; one that the phone sends silently, as
  it does with all the old ones when it connects, only counts in the badge.
- **A press is for what you saw**: when another message, or a call, has come or gone by itself in
  the last 0.7 seconds, a press dismisses nothing.
- **A call** takes the screen with the caller's name while the phone rings. A press hides it
  (the phone goes on ringing). A missed call is shown for a moment.
- **Only some apps**: list them, e.g. `Messages, WhatsApp, Discord`, and only those take the dial.

The dial holds what the phone still has: a message cleared on the phone leaves the dial.

### The weather's city

Type the city in the dial's settings, then look at the weather face. If several places have that
name, the dial asks "Which place?": turn to see them, press to pick. The pick is remembered. To
pick again, change what you typed. Adding the region or country narrows the list:
`Springfield, Illinois`, `Paris, France`, `Paris, US`.

When the weather can't be fetched, the last one stays, with "from 21:40" on it once it is old, and
goes after a day. It is asked for again after a minute, then less often.

### Look

- **Font**: IBM Plex Sans (HubDeck's own letters before 0.3.0, and still in it since), or Noto
  Sans, Liberation Sans, Noto Serif, Liberation Serif, Noto Sans Mono or Liberation Mono. A font
  the computer doesn't have is drawn in HubDeck's own.
- **Colour**: the ring, the badge and the highlights in purple, blue, teal, green, amber, orange,
  red, pink or white.
- **Colour intensity**: pastel, light, vivid, bold or deep. Pastel is the soft colour the dial
  starts with; deep is the darkest, e.g. a deep red or a royal blue. White is the same at every
  intensity. Small coloured words stay a little lighter where the colour picked would be too dim
  to read.
- **Background**: dark purple, black, graphite, navy, forest green or wine red. The weather's
  skies and the green call screen keep their own colours.
- **Low charge**: on the phone face the ring turns red when the charge is below the level you
  set. With red as the dial's colour that would not show, red on red, so the ring keeps its
  colour and the face says "Low battery" instead.
- **Motion**: the sky moves, the clock's ring counts seconds and a GIF or video background plays. Set it
  to still pictures if you prefer, or if it slows HubDeck down.

### Background picture

The clock and phone faces can have a picture of yours behind them. The weather, messages, calls
and the volume ring keep their own backgrounds.

- **Background picture**: the full path of a PNG, JPEG, GIF or WebP file, or of a video (MP4,
  MOV, WebM, MKV). A PNG or JPEG can be a
  photo straight from a camera or phone, up to 25 MB and 40 million pixels: the plugin shrinks
  it itself, and stands a photo upright that the phone stored on its side. A GIF that moves
  plays (see below): up to 25 MB and 8 million pixels. A video plays too (see below), whatever
  its size, if the computer has ffmpeg. A WebP is not
  shrunk: at most 500 KB and about 4 million pixels (2560 x 1440 still goes). Type or paste the
  path, e.g. `/home/you/Pictures/dial.jpg` or `~/Pictures/dial.jpg`. In Dolphin, select the file and press Ctrl+Alt+C (Copy Location),
  then paste. Whatever its shape, the picture fills the round screen, with what doesn't fit cut
  off evenly. A file that can't be used is said on the dial for a few seconds and in HubDeck's
  log, and the plain background stays.
- **Picture: darken**: not at all, a little, medium or a lot, so the clock and the words read
  on it. A bright picture needs more.
- **Picture: turning the dial**: to place the picture, set this to *Zooms the picture*, *Moves
  the picture left and right* or *Moves the picture up and down*, and turn the dial on the clock
  or phone face. The picture shows as it sits, not darkened, with the zoom (100% to 400%) or how
  far it was moved. A picture that only just fills the screen one way has nowhere to move that
  way until it is zoomed. Set it back to *Does its usual job* when the picture sits right. The
  plugin remembers it for that file.

The plugin reads a PNG or JPEG once, on the side, which takes up to a second or two for a very
big photo; the plain background shows until then. It keeps a small copy and sends HubDeck only
the 240 x 240 square the dial shows, cut again when you zoom or move the picture. So a big photo
is no more work for HubDeck than a small one, and it stays sharp zoomed all the way in.

A WebP goes into every picture sent to HubDeck as the file it is, and HubDeck unpacks it again
for each one; the clock with its seconds ring sends one a second. If HubDeck feels slower with a
WebP, save it as a PNG or JPEG, or set Motion to still pictures.

A GIF that moves plays behind the clock and phone faces, round and round, whatever the file
says about stopping. Each picture comes when the file says and a round takes as long as in the
file. The dial is sent a new picture ten times a second at most, so a GIF with more pictures
than that has some left out: one of 25 a second shows every third. (A round shorter than 0.2
seconds takes 0.2.) Of a GIF longer than 20 seconds, the first 20 play. The plugin reads the
file once, on the side, into the squares the dial shows; after you zoom or move it, the first
picture stands still for a second or two while they are cut again. With Motion set to still
pictures, the first picture stays. A moving picture is more work for HubDeck than a still one:
up to ten pictures a second instead of one. If HubDeck feels slower with it, set Motion to
still pictures.

A video (MP4, MOV, WebM or MKV) plays the same way: its first 20 seconds, ten pictures a second,
round and round, without its sound. That is up to 200 pictures in a round. The plugin does not
read the video itself: it runs ffmpeg, which the computer must have, when the file is set or
changed, and again after you zoom or move the picture. ffmpeg makes the video's first picture
and the dial's 240 x 240 squares, as small JPEG files, and ends; nothing of it runs while the
video plays. It is started with no shell, reads that one file and nothing the file may point
to, unpacks the video on one thread at low priority, and is stopped if it takes more than 30
seconds.
A video filmed with the phone upright stands upright. If ffmpeg is missing or can't read the
file, the dial says so.

## Limits

- **In HubDeck 0.2.5 and 0.2.6, don't bind a double press on the dial next to Phone dial.** These
  never run a double press on a control that has a plugin's action, and the dial takes it as two
  presses. From 0.2.7 it works.
- **In HubDeck 0.2.5 and 0.2.6, a hold on the dial also presses it.** What you bound to the hold
  runs, and so does the dial's press. From 0.2.7 only the hold runs. In every version, with a hold
  bound, the dial's press acts when you let go, not when you push.
- **In HubDeck 0.2.5, the push that wakes a dark deck may also press the dial.** HubDeck tells the
  plugin only that the dial was let go, which looks like a press.
- **On a knob, or as the dial's hold, Phone dial draws nothing.** Its turns and presses work;
  messages and calls need the dial's screen.
- **It can't answer or mute calls.** KDE Connect can't answer calls, and its "Mute Call" button
  is only reachable from its own desktop notification.
- **It can't always know when a call ends.** KDE Connect, up to 26.12 at least, doesn't announce
  answered or rejected calls. The key stops flashing when KDE Connect closes its popup for the
  call. When you close that popup yourself, or have these popups switched off, the key flashes
  until a minute has passed.
- **KDE Connect can be late to notice that the phone has left.** A phone that walks out of Wi-Fi
  says no goodbye. KDE Connect 26.12 noticed after about a minute, and so did 26.08, but only
  after 16 minutes when something was sent to the phone meanwhile; 25.12 had not after two and a
  half minutes, and may take up to two hours. Until then the keys show the phone as connected,
  away mode's delay hasn't begun, and a text is said to be sent though the phone didn't get it.
- **With two players open on the phone, the media key can show the wrong one.** KDE Connect
  stays with one player, also when it is paused and another plays. Close the one you don't use,
  or pick the other in KDE Connect's own window.
- **It doesn't start KDE Connect again.** When KDE Connect is quit, it stays quit, and the keys say
  that the phone is offline. Only the plugin's own start (HubDeck's start) may start it.
- **Away mode waits for the phone after a start.** When HubDeck or KDE Connect starts, for example
  after you log in, away mode does nothing until the phone has connected once. So it doesn't lock
  the screen while the phone is only slow to connect, and it doesn't lock it either when the phone
  isn't there at all.
- **There is no city search in the settings.** HubDeck's own weather has a search button there; a
  plugin can't add one, so places are picked on the dial.
- **A WebP stored sideways shows sideways.** Phones often store a photo turned, with a note to
  show it upright. The plugin follows that note for a JPEG or PNG; a WebP goes to HubDeck as it
  is, and HubDeck's renderer does not read the note.
- **The background picture is named by its path, not picked.** Type or paste it.
- **A WebP background is not shrunk.** The file goes to HubDeck as it is, which is why it has a
  small size limit. An animated WebP is not taken: save it as a GIF.
- **A video plays its first 20 seconds, without sound,** at ten pictures a second, and needs
  ffmpeg on the computer.
- **A HEIC or AVIF photo is not taken.** Save it as a JPEG or PNG.
- **Colours are taken as ordinary sRGB.** A photo with another colour profile, or an HDR video,
  can look paler or darker than in other programs.
- **Two kinds of big photo are refused sooner**: a progressive JPEG, as photo editors save it,
  above about 22 million pixels, and an interlaced PNG above 8 million. Save it the ordinary way,
  or smaller.
- **A photo can wait for a video.** They are read one after the other, so a photo set while a
  video is still being read may take up to 45 seconds to show.
- **A JPEG in CMYK colours is not shown.** Those come from print work, not from cameras;
  neither the plugin nor HubDeck's renderer reads them, and the dial says so. Save the picture
  as RGB.
- **A few rare kinds of JPEG are not read by the plugin**: 12 bits, arithmetic coding and
  lossless JPEG. Such a file goes to HubDeck as it is when it is small enough for that (500 KB,
  4 million pixels), and HubDeck may draw it wrong; a bigger one is refused. Save it as an
  ordinary JPEG or a PNG.

## If something doesn't work

1. Check KDE Connect sees the phone:

   ```bash
   kdeconnect-cli -a
   ```

2. Look at what the plugin told HubDeck:

   ```bash
   grep -h "io.github.catjak.kdeconnect" ~/.local/share/dev.hubdeck.app/logs/hubdeck*.log | tail -n 50
   ```

3. An error nobody expected is kept in `errors.log`, in the plugin's folder. The file is there only
   once there has been one:

   ```bash
   cat ~/.local/share/dev.hubdeck.app/plugins/kdeconnect/errors.log
   ```

4. For a problem with the dial, turn on the plugin's debug log, do the thing that fails, and
   read the log. The log is on while a file named `debug.txt` (or just `debug`) is in the
   plugin's folder; an empty file will do, made in a file manager or with:

   ```bash
   touch ~/.local/share/dev.hubdeck.app/plugins/kdeconnect/debug.txt
   ```

   ```bash
   cat ~/.local/share/dev.hubdeck.app/plugins/kdeconnect/debug.log
   ```

   No restart is needed: the plugin notices the file within a few seconds, and `debug.log`
   then starts with a line "debug log switched on" and the plugin's version. If that line
   does not come, the file is not in the plugin's folder or has another name. The log records
   what HubDeck sent and what the dial did with it: events, settings' choices and counts,
   never message texts, names or cities. Delete the file to turn it off.

   While the log is on it also notes how much memory and processor the plugin and HubDeck take:
   when the log starts, and every ten minutes after. So a long run, with a moving picture for
   one, can be judged afterwards from these lines alone:

   ```bash
   grep " memory: " ~/.local/share/dev.hubdeck.app/plugins/kdeconnect/debug.log
   ```

   Each says the memory now and the most there has been, the share of a processor core used
   and the pictures sent to HubDeck since the line before. HubDeck's figures are read from
   `/proc`, on Linux. (`debug.log` is emptied when it passes 1 MB.)

Please include these logs when you open an issue.

## Privacy

Everything stays on your computer except the weather. The background picture is read from your
disk and handed to HubDeck on this computer; the plugin never changes the file. The weather comes from
[Open-Meteo](https://open-meteo.com/), free and without an account: the city you type and the
coordinates of the place picked are sent to it, nothing else. A press set to open the forecast
opens a page of meteoblue.com in your browser.

## Development

`plugin.js` talks to the KDE Connect daemon over the D-Bus session bus with `busctl`, listens for
its signals (battery, calls, notifications, phones coming and going) with `busctl monitor`, and
sends texts with `kdeconnect-cli`. `dial.js` draws the dial's screen as SVG, fitting text with the
letter widths in `metrics.js`. `picture.js` reads a background picture's kind and size from the
file's first bytes. A PNG or JPEG is read into pixels by `png.js` and `jpeg.js` (the plugin's own
readers: Node's zlib and nothing else), made smaller by `shrink.js`, and the square the dial shows
goes into the dial's SVG as a small PNG; `picture-worker.js` does the reading on a thread of its
own. A GIF is read by `gif.js`, also the plugin's own; one that moves becomes the dial's squares
on that thread, each with how long the file shows it, and a timer of its own sends the dial the
next when it is due. A video is not read by the plugin: `video.js` runs ffmpeg on it, for its
first picture and for the dial's squares as JPEG files, and they play as a GIF's do. Scrolling
is done by `scroll.py`, which `scroll.js` starts on the first turn that scrolls: Node can't make a
uinput device, Python can with its standard library. A WebP goes into the SVG as the file it is, and HubDeck's renderer draws it.
HubDeck starts the plugin and talks to it over a local WebSocket;
see HubDeck's [`docs/PLUGINS.md`](https://github.com/Przemotar/hubdeck/blob/main/docs/PLUGINS.md).
Away mode is remembered in `away.json`, the weather places picked in `places.json` and how each
background picture was zoomed and moved in `pictures.json`, in the plugin's folder.

The tests run the plugin against a fake HubDeck and a fake KDE Connect daemon
(`test/mock-kdeconnect.py`) on a private session bus, so they need no phone. `test/run.mjs` runs
all the files, three at a time; `test/bench.mjs` is what the newer ones share. They need
`dbus-run-session`, Python 3 and `dbus-next`:

```bash
pip install dbus-next
```

```bash
npm install
```

```bash
npm test
```

Only some of them, by the file's name (`messages`, `actions`, `phones`, `pictures`, `e2e`):

```bash
npm test -- messages phones
```

## License

Copyright (C) 2026 CatJak

This program is free software: you can redistribute it and/or modify it under the terms of the
GNU General Public License as published by the Free Software Foundation, version 3.

This program is distributed in the hope that it will be useful, but WITHOUT ANY WARRANTY; without
even the implied warranty of MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE. See the
[GNU General Public License](LICENSE) for more details.

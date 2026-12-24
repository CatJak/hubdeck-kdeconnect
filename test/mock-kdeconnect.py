#!/usr/bin/env python3
"""A stand-in for the KDE Connect daemon on the session bus, for testing without a phone.

Serves the parts of org.kde.kdeconnect the plugin uses, for one phone with id "phone1".
Reads commands on stdin to fake phone events:
  battery <percent> <charging 0|1>   ring <name>   missed <name>   answered
  notify <id> <app> <title>          sticky <id> <app> <title> (can't be dismissed)
  unnotify <id>                      reachable <0|1>
  flood <id> <times> (that notification is updated that many times at once)
  update <id> <app> <title>          its words change, announced as KDE Connect 26.04 to 26.12 does:
                                     ready() on the notification itself and nothing else
  updated <id> <app> <title>         the same as KDE Connect's master announces it since December
                                     2026: notificationUpdated() as well
  quiet <id> <app> <title>           it is there, but nothing announces it
  leave / return                     the phone drops off and its notifications go with no word;
                                     it comes back and posts them again, silent, numbered from 1
  talking <name> / ended <name>      a call answered or over, as the master announces it
  laptop <0|1>                       a paired laptop is connected too; its id sorts first
  smsplugin <0|1>                    KDE Connect's SMS plugin is loaded for the phone or not
  lag <seconds>                      the phone takes that long to take a new media volume
  storm <times>                      deviceListChanged that many times at once
  mediaburst <times>                 the media's propertiesChanged that many times at once
  signal <type> <strength>           media <playing 0|1> <title>|<artist>
  mediaover                          the player on the phone is closed
  volumeis <0-100>                   the media volume was changed on the phone itself
  lost <0|1>                         the phone drops out of reach or is back, and nothing says so
A title may carry the text after a "|": notify n1 Messages Mum|Dinner on Sunday?
Also plays a computer media player (org.mpris.MediaPlayer2.mock) and the phone's media volume.
activeNotifications answers in no useful order, as the real one does (the keys of a QHash).
Like the real daemon, "ring" sends callReceived("callReceived", ...) and "answered" closes the
call's desktop notification (a CloseNotification call), which is all the daemon does then.
Logs each method the plugin calls to stdout as "CALL <member> <args>", and each time a
notification is read as "CALL read <id>".
Needs: pip install dbus-next
"""
import asyncio
import hashlib
import sys

from dbus_next import Message
from dbus_next.aio import MessageBus
from dbus_next.service import ServiceInterface, dbus_property, method, signal, PropertyAccess

DEV = "phone1"
LAPTOP = "laptop0"
BASE = f"/modules/kdeconnect/devices/{DEV}"


def log(*a):
    print("CALL", *a, flush=True)


class Daemon(ServiceInterface):
    def __init__(self):
        super().__init__("org.kde.kdeconnect.daemon")

    @method()
    def devices(self, onlyReachable: "b", onlyPaired: "b") -> "as":
        return sorted(self.deviceNames_(onlyReachable))

    @method()
    def deviceNames(self, onlyReachable: "b", onlyPaired: "b") -> "a{ss}":
        return self.deviceNames_(onlyReachable)

    def deviceNames_(self, only_reachable):
        names = {LAPTOP: "Thinkpad"} if state["laptop"] else {}
        if state["reachable"] or not only_reachable:
            names[DEV] = "Pixel"
        return names  # by id, as the real one's QMap

    @signal()
    def deviceListChanged(self):
        pass


class Device(ServiceInterface):
    def __init__(self, name="Pixel", kind="phone"):
        super().__init__("org.kde.kdeconnect.device")
        self._name, self._kind = name, kind

    @dbus_property(access=PropertyAccess.READ, name="name")
    def device_name(self) -> "s":
        return self._name

    @dbus_property(access=PropertyAccess.READ, name="type")
    def device_type(self) -> "s":
        return self._kind

    @dbus_property(access=PropertyAccess.READ)
    def isReachable(self) -> "b":
        return state["reachable"] if self._kind == "phone" else state["laptop"]

    @method()
    def hasPlugin(self, name: "s") -> "b":
        return self._kind == "phone" and (name != "kdeconnect_sms" or state["smsplugin"])

    @signal()
    def reachableChanged(self, r) -> "b":
        return r


class Battery(ServiceInterface):
    def __init__(self):
        super().__init__("org.kde.kdeconnect.device.battery")

    @dbus_property(access=PropertyAccess.READ)
    def charge(self) -> "i":
        return state["charge"]

    @dbus_property(access=PropertyAccess.READ)
    def isCharging(self) -> "b":
        return state["charging"]

    @signal()
    def refreshed(self, c, n) -> "bi":
        return [c, n]


class Telephony(ServiceInterface):
    def __init__(self):
        super().__init__("org.kde.kdeconnect.device.telephony")

    @signal()
    def callReceived(self, e, n, c) -> "sss":
        return [e, n, c]


class FindMyPhone(ServiceInterface):
    def __init__(self):
        super().__init__("org.kde.kdeconnect.device.findmyphone")

    @method()
    def ring(self):
        log("ring")


class Clipboard(ServiceInterface):
    def __init__(self):
        super().__init__("org.kde.kdeconnect.device.clipboard")

    @method()
    def sendClipboard(self):
        log("sendClipboard")


class Notifications(ServiceInterface):
    def __init__(self):
        super().__init__("org.kde.kdeconnect.device.notifications")

    @method()
    def activeNotifications(self) -> "as":
        return sorted(state["notes"], key=lambda n: hashlib.md5(n.encode()).digest())

    @signal()
    def notificationPosted(self, i) -> "s":
        return i

    @signal()
    def notificationRemoved(self, i) -> "s":
        return i

    @signal()
    def notificationUpdated(self, i) -> "s":
        return i


class Note(ServiceInterface):
    def __init__(self, nid, app, title, dismissable=True, silent=False):
        super().__init__("org.kde.kdeconnect.device.notifications.notification")
        title, _, text = title.partition("|")
        self.nid, self._app, self._title, self._text, self._dismissable = nid, app, title, text or "body", dismissable
        self._silent = silent

    def say(self, title):
        self._title, _, text = title.partition("|")
        self._text = text or "body"

    @dbus_property(access=PropertyAccess.READ)
    def appName(self) -> "s":
        log("read", self.nid)
        return self._app

    @dbus_property(access=PropertyAccess.READ)
    def title(self) -> "s":
        return self._title

    @dbus_property(access=PropertyAccess.READ)
    def text(self) -> "s":
        return self._text

    @dbus_property(access=PropertyAccess.READ)
    def dismissable(self) -> "b":
        return self._dismissable

    @dbus_property(access=PropertyAccess.READ)
    def silent(self) -> "b":
        return self._silent

    @signal()
    def ready(self):
        pass

    @method()
    def dismiss(self):
        log("dismiss", self.nid)
        if self._dismissable:  # like the real one: a no-op for notes the phone keeps
            loop.call_soon(remove_note, self.nid)


class NotificationServer(ServiceInterface):
    """The desktop's notification server, so the daemon has someone to close its notification with."""

    def __init__(self):
        super().__init__("org.freedesktop.Notifications")

    @method()
    def CloseNotification(self, id: "u"):
        pass


class Connectivity(ServiceInterface):
    def __init__(self):
        super().__init__("org.kde.kdeconnect.device.connectivity_report")

    @dbus_property(access=PropertyAccess.READ)
    def cellularNetworkType(self) -> "s":
        return state["network"][0]

    @dbus_property(access=PropertyAccess.READ)
    def cellularNetworkStrength(self) -> "i":
        return state["network"][1]

    @signal()
    def refreshed(self, t, s) -> "si":
        return [t, s]


class MprisRemote(ServiceInterface):
    def __init__(self):
        super().__init__("org.kde.kdeconnect.device.mprisremote")

    @dbus_property(access=PropertyAccess.READWRITE)
    def volume(self) -> "i":
        return state["phone_volume"]

    @volume.setter
    def volume(self, v: "i"):
        log("phonevolume", v)
        if state["lag"]:
            loop.call_later(state["lag"], state.__setitem__, "phone_volume", v)
        else:
            state["phone_volume"] = v

    @dbus_property(access=PropertyAccess.READ)
    def player(self) -> "s":
        return state["media"]["player"]

    @dbus_property(access=PropertyAccess.READ)
    def isPlaying(self) -> "b":
        return state["media"]["playing"]

    @dbus_property(access=PropertyAccess.READ, name="title")
    def song_title(self) -> "s":
        return state["media"]["title"]

    @dbus_property(access=PropertyAccess.READ)
    def artist(self) -> "s":
        return state["media"]["artist"]

    @method()
    def sendAction(self, action: "s"):
        log("media", action)

    @signal()
    def propertiesChanged(self):
        pass


class Player(ServiceInterface):
    """A media player on the computer."""

    def __init__(self):
        super().__init__("org.mpris.MediaPlayer2.Player")

    @dbus_property(access=PropertyAccess.READ)
    def PlaybackStatus(self) -> "s":
        return "Paused"

    @method()
    def PlayPause(self):
        log("PlayPause")


class Conversations(ServiceInterface):
    def __init__(self):
        super().__init__("org.kde.kdeconnect.device.conversations")

    # the real one takes a list of (s) structs; kdeconnect-cli builds it, the plugin uses the cli
    @method()
    def sendWithoutConversation(self, addresses: "av", text: "s", attachments: "av"):
        log("sms", text)


state = {"reachable": True, "charge": 80, "charging": False, "notes": {}, "network": ["LTE", 3], "phone_volume": 50, "lag": 0, "laptop": False, "smsplugin": True, "gone": [], "media": {"player": "", "playing": False, "title": "", "artist": ""}}
bus = None
ifaces = {}
loop = None


def add_note(note):
    state["notes"][note.nid] = note
    bus.export(f"{BASE}/notifications/{note.nid}", note)


def remove_note(nid):
    if nid in state["notes"]:
        bus.unexport(f"{BASE}/notifications/{nid}")
        del state["notes"][nid]
        ifaces["notes"].notificationRemoved(nid)


async def stdin_lines():
    reader = asyncio.StreamReader()
    await loop.connect_read_pipe(lambda: asyncio.StreamReaderProtocol(reader), sys.stdin)
    while line := await reader.readline():
        yield line.decode().strip().split(" ", 3)


async def main():
    global bus, loop
    loop = asyncio.get_running_loop()
    bus = await MessageBus().connect()
    ifaces.update(daemon=Daemon(), device=Device(), battery=Battery(), tel=Telephony(), notes=Notifications())
    bus.export("/modules/kdeconnect", ifaces["daemon"])
    bus.export(BASE, ifaces["device"])
    bus.export(f"/modules/kdeconnect/devices/{LAPTOP}", Device("Thinkpad", "laptop"))
    bus.export(f"{BASE}/battery", ifaces["battery"])
    bus.export(f"{BASE}/telephony", ifaces["tel"])
    bus.export(f"{BASE}/findmyphone", FindMyPhone())
    bus.export(f"{BASE}/clipboard", Clipboard())
    bus.export(f"{BASE}/notifications", ifaces["notes"])
    bus.export(BASE, Conversations())
    ifaces["net"] = Connectivity()
    bus.export(f"{BASE}/connectivity_report", ifaces["net"])
    ifaces["media"] = MprisRemote()
    bus.export(f"{BASE}/mprisremote", ifaces["media"])
    desktop = await MessageBus().connect()
    desktop.export("/org/freedesktop/Notifications", NotificationServer())
    desktop.export("/org/mpris/MediaPlayer2", Player())
    await desktop.request_name("org.mpris.MediaPlayer2.mock")
    await desktop.request_name("org.freedesktop.Notifications")
    await bus.request_name("org.kde.kdeconnect")
    print("READY", flush=True)
    async for cmd in stdin_lines():
        match cmd:
            case ["battery", pct, chg]:
                state["charge"], state["charging"] = int(pct), chg == "1"
                ifaces["battery"].refreshed(state["charging"], state["charge"])
            case ["ring", name]:
                ifaces["tel"].callReceived("callReceived", "+100", name)
            case ["missed", name]:
                ifaces["tel"].callReceived("missedCall", "+100", name)
            case ["answered"]:
                await bus.call(Message(destination="org.freedesktop.Notifications", path="/org/freedesktop/Notifications",
                                       interface="org.freedesktop.Notifications", member="CloseNotification",
                                       signature="u", body=[7]))
            case ["notify" | "sticky" as kind, nid, app, title]:
                add_note(Note(nid, app, title, dismissable=kind == "notify"))
                ifaces["notes"].notificationPosted(nid)
            case ["update" | "updated" as kind, nid, _, title]:
                state["notes"][nid].say(title)
                state["notes"][nid].ready()
                if kind == "updated":
                    ifaces["notes"].notificationUpdated(nid)
            case ["quiet", nid, app, title]:
                add_note(Note(nid, app, title))
            case ["leave"]:
                state["reachable"] = False
                state["gone"] = list(state["notes"].values())
                for note in state["gone"]:
                    bus.unexport(f"{BASE}/notifications/{note.nid}")
                state["notes"].clear()
                ifaces["device"].reachableChanged(False)
                ifaces["daemon"].deviceListChanged()
            case ["return"]:
                state["reachable"] = True
                ifaces["device"].reachableChanged(True)
                ifaces["daemon"].deviceListChanged()
                await asyncio.sleep(0.2)
                for i, old in enumerate(state["gone"], 1):
                    add_note(Note(str(i), old._app, f"{old._title}|{old._text}", old._dismissable, silent=True))
                    ifaces["notes"].notificationPosted(str(i))
            case ["talking" | "ended" as event, name]:
                ifaces["tel"].callReceived({"talking": "talking", "ended": "callEnded"}[event], "+100", name)
            case ["laptop", there]:
                state["laptop"] = there == "1"
                ifaces["daemon"].deviceListChanged()
            case ["smsplugin", there]:
                state["smsplugin"] = there == "1"
            case ["lag", seconds]:
                state["lag"] = float(seconds)
            case ["storm", times]:
                for _ in range(int(times)):
                    ifaces["daemon"].deviceListChanged()
            case ["mediaburst", times]:
                for _ in range(int(times)):
                    ifaces["media"].propertiesChanged()
            case ["unnotify", nid]:
                remove_note(nid)
            case ["flood", nid, times]:
                for _ in range(int(times)):
                    ifaces["notes"].notificationUpdated(nid)
            case ["signal", kind, strength]:
                state["network"] = [kind, int(strength)]
                ifaces["net"].refreshed(kind, int(strength))
            case ["media", playing, *words]:
                title, _, artist = " ".join(words).partition("|")
                state["media"] = {"player": "Spotify", "playing": playing == "1", "title": title, "artist": artist}
                ifaces["media"].propertiesChanged()
            case ["reachable", r]:
                state["reachable"] = r == "1"
                ifaces["device"].reachableChanged(state["reachable"])
                ifaces["daemon"].deviceListChanged()
            case ["mediaover"]:
                state["media"] = {"player": "", "playing": False, "title": "", "artist": ""}
                ifaces["media"].propertiesChanged()
            case ["volumeis", volume]:
                state["phone_volume"] = int(volume)
            case ["lost", gone]:
                state["reachable"] = gone != "1"
        print("OK", *cmd, flush=True)


asyncio.run(main())

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/logo-dark.png">
    <img src="docs/logo-light.png" alt="Stitch" width="420">
  </picture>
</p>

<p align="center"><b>Your own AI studio and storyteller, running on your PC.</b></p>

<p align="center">
  <a href="https://github.com/Darker117/stitch-releases/releases/latest"><b>⬇ Download for Windows</b></a> · <a href="https://github.com/Darker117/stitch-releases/releases/latest"><b>Android app</b></a> · <a href="https://github.com/Darker117/stitch-releases/releases/latest"><b>iPhone app</b></a>
</p>

<p align="center">
  <img src="docs/screenshots/story.png" alt="Playing a story: every turn illustrated, with the characters' lines in speech bubbles" width="900">
</p>

## What is Stitch?

Stitch puts a whole creative studio in one desktop app, running on your own graphics card:

- **Stories that see, speak and move.** Play interactive adventures that illustrate every turn, letter the dialogue into speech bubbles, animate scenes into clips and read each line in the right character's voice.
- **Characters that stay themselves.** Create a character once and they look and sound the same in every picture, clip, voice line and story.
- **A studio for everything else.** Images, video, voices and full songs. There's also a video editor and a music studio with stem splitting and a DAW, whose effects Stitch can write for you.
- **Talk to it, or hand it the work.** Chat or voice-chat with Stitch, or give an agent a task and let it run the app for you.
- **Make it yours.** Add skills (plug-ins for any part of Stitch), import Chub.ai character cards, and pick themes or live wallpapers.

Your characters, stories and creations stay on your machine. Got more than one PC? Link them and Stitch shares the work.

## Download

Get the latest installer from the [**Releases**](https://github.com/Darker117/stitch-releases/releases/latest) page and run `Stitch-Setup-<version>.exe`.

Stitch keeps itself up to date: when a new version comes out it downloads in the background and asks before restarting.

> Windows may show a SmartScreen warning because the installer isn't signed yet. Choose **More info → Run anyway**.

You'll need Windows 10 or 11 and an NVIDIA graphics card.

## Stitch on your phone

The Stitch app for Android and iPhone is a remote for Stitch on your PC. Chats, stories, characters and generations all run on your graphics card and stay in your library. The phone just drives it, with the same look and every feature. Tablets and iPads get the PC's layout.

**Android**

- **Install:** on your phone, download `Stitch-Android-<version>.apk` from the [**Releases**](https://github.com/Darker117/stitch-releases/releases/latest) page and open it. Allow installing from your browser when Android asks.

**iPhone and iPad** (iOS 16 or newer)

- **Install:** on your PC, download `Stitch-iOS-<version>.ipa` from the [**Releases**](https://github.com/Darker117/stitch-releases/releases/latest) page. Install it with [Sideloadly](https://sideloadly.io) (free), signing in with your own Apple ID.
- **First launch:** on the iPhone, trust your Apple ID under **Settings → General → VPN & Device Management**. Then turn on **Settings → Privacy & Security → Developer Mode** when iOS asks.
- **Keep it going:** with a free Apple ID, iOS asks you to reinstall the app every 7 days. Installing over the old app keeps your data. The app tells you when a new version is out.

**Both**

- **Pair once:** in Stitch on the PC, open **Settings → Phone → Pair a phone** and scan the QR code.
- **Use it anywhere:** at home it talks to your PC over Wi-Fi. Turn on **Access from anywhere** to keep going on mobile data. When there's no internet, connect straight to your PC's own Wi-Fi. On iPhone you join that network yourself: the app copies its password and shows you the steps.
- **Make things on the phone too:** text, images and voice can also run on the phone itself. Your stories keep working away from your PC and sync back when it's reachable again.

The app's source lives in [`mobile/`](mobile). The iPhone build is on the [`ios-app`](https://github.com/Darker117/stitch/tree/ios-app) branch until it's merged.

## A look inside

| | |
|:---:|:---:|
| <img src="docs/screenshots/home.png" alt="The start page" width="440"><br>Ask for anything, or start from a quick idea | <img src="docs/screenshots/stories.png" alt="Stories" width="440"><br>Pick up a story where you left it |
| <img src="docs/screenshots/characters.png" alt="Characters" width="440"><br>Characters that stay on-model everywhere | <img src="docs/screenshots/music.png" alt="The music library" width="440"><br>Make songs and split them into stems |
| <img src="docs/screenshots/daw.png" alt="The DAW" width="440"><br>Finish them in the built-in DAW | <img src="docs/screenshots/skills.png" alt="Skills" width="440"><br>Skills add new abilities to any part of Stitch |

---

<sub>Building from source? See [docs/DEVELOPMENT.md](docs/DEVELOPMENT.md).</sub>

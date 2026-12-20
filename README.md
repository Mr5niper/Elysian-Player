# Elysian Player

<img width="1388" height="814" alt="image" src="https://github.com/user-attachments/assets/5c2de2de-fec5-4900-aa61-93e6846c904b" />


A music player for Windows. The interface is drawn with WebView2, which already
ships with Windows, so the whole thing stays a single executable of about forty
megabytes. Audio runs on miniaudio.

- **Version**: 2.6.5.0
- **License**: MIT
- **OS**: Windows 10 or 11 (WebView2 runtime required, see below)
- **Python**: exactly **3.13.12**

---

## Features

* Plays MP3, FLAC, WAV and OGG.
* Plays from one song into the next with no gap. The next song is read into
  memory while the current one plays and its audio starts on the very next
  sample, as long as both songs have the same sample rate and the next one
  has finished loading. MP3s are trimmed of the silence encoders add at each
  end, when the file says how much that is.
* Reads title, artist, album and duration from tags with mutagen. Untagged
  files fall back to their filename.
* Shows embedded album art. If a track has none, the folder it lives in is
  checked for `cover.jpg`, `folder.jpg`, `front.jpg`, `album.jpg`, `cover.png`
  or `folder.png`. Resolved covers are cached to local disk, so a large
  library only decodes each one once, not on every launch.
* Pick the app's own accent color from a built-in picker, no OS dialog
  involved; the whole interface, waveform included, re-derives from
  whatever is chosen. See [Appearance](#appearance).
* Draws a waveform of the current track, sized to the cover beside it.
* Double-click the cover or the waveform to swap the whole row into a live
  visualizer instead. Five modes to cycle through, then back to normal.
  See [Visualizer](#visualizer).
* Save and load M3U playlists. Paths are written relative to the playlist file
  where possible, so a playlist survives moving the folder it sits in.
* Drag audio files or folders onto the window to add them.
* Double-click an audio file in Explorer to play it, once the file type is
  associated with the executable. It plays the file you opened, whether or not
  it was already in the playlist.
* Only one copy runs at a time. Opening another file hands it to the player
  that is already running instead of starting a second one, and brings that
  window to the front so you can actually see it happened.
* Filter the playlist by title, artist, album or filename as you type. The
  playlist shows track number, title, artist, album and duration; the album
  column hides itself when the window is narrower than 820px.
* Drag rows to reorder. A row dropped on another lands above it; drop it on
  the lower half of the last row, or below it, to move it to the end.
  Selection works as it does in Explorer: ctrl-click
  toggles one row, shift-click takes the whole run from the last row you
  clicked, and ctrl+shift-click adds that run to what is already selected.
* Typing into any filter box never triggers a playback shortcut, even if the
  key you typed happens to be one that normally would.
* Shuffle draws from a bag, so every track plays once before any repeats.
  Repeat cycles off, all, one.
* Click the speaker icon to mute. The slider keeps your volume, unmuting
  restores it, and moving the volume while muted unmutes.
* Remove a single song with the × that appears at the end of its row when
  you hover over it, or remove every selected song with `Delete`.
* Clear the whole playlist from the toolbar or with `Ctrl+Shift+Delete`. It
  asks first, and a folder scan running at the time stops rather than
  refilling the list you just emptied.
* Restores your playlist, current track, volume, shuffle and repeat state on
  the next launch, and resumes the last track from where you stopped the first
  time you press play.

### Library

<img width="1738" height="1510" alt="image" src="https://github.com/user-attachments/assets/38dc6417-3f35-4db2-9c74-618fc16d345e" />


A second way to get at your music, separate from the playlist. Point it at
one or more folders and it builds a small index of what it finds, so
browsing works even if the folders themselves are slow, on a NAS, or briefly
unreachable.

* **Five tabs**: Albums, Playlists, Artists, Genres and Songs. Albums groups by album
  title and artist together, so a band's records line up in the order they
  came out. Opening an artist or a genre breaks its tracks into album
  sections rather than one flat pile, with anything that has no album tag
  collected at the end under its own heading. Songs lists every track and is
  searchable on its own, broken into the same album sections. Playlists is
  described below.
* **Playlists tab**: every `.m3u` and `.m3u8` file inside your library
  folders, found during a scan. Click one to open it. Drag rows to reorder
  them (select several first to move them together), press `Delete` or use
  Remove to take tracks out, and use Sort for title, artist, album, length,
  file location, reverse order or shuffle, or to remove duplicates and
  missing files. Click the name to rename the file. Every change is saved to
  the file straight away, and Undo steps back through the changes made
  since it was opened. Files that no longer exist stay in the list, marked
  missing, so opening and saving a playlist never drops anything on its own.
  New Playlist asks for a name and where to save it, in a folder browser
  that only shows your library folders and what is inside them, with New
  Folder to make one on the spot. It opens in the folder you last saved a
  playlist to, or the first library folder's `Playlists` folder if there
  is one. Delete moves the file to the Recycle Bin where Windows has one for
  that folder; on a network share it is deleted outright, so it asks first.
  Paths are written relative to the playlist file, and an older `.m3u`
  saved in the Windows code page keeps that encoding when every name still
  fits in it.
* **Add tracks to a playlist from anywhere in the library.** Drag tracks out
  of an album, artist, genre or Songs and a panel of your playlists appears
  to drop them on, or select them and use Add to saved playlist. Either way
  can also start a new playlist from them, saved through the same folder
  browser.
* **Same album, same artist, whatever the spelling.** A tagger who wrote
  `NEVERMIND` on one track and `Nevermind` on the rest still gets one album,
  not two, and sorting ignores both case and leading punctuation, so
  `"Weird Al" Yankovic` files under W instead of jumping to the front on its
  quote mark.
* **Sort names for anything that should file somewhere other than its own
  first letter.** `The Beatles` sorts under T on its own, the same way most
  file browsers would; setting a Sort Artist of `Beatles, The` files it
  under B instead, without renaming anything you actually see. Album, Artist,
  Album Artist and Title each have their own sort-name field, editable on
  their own Sorting tab in the tag editor, next to Album Art.
  Leave it blank and a name still files sensibly on its own, exactly as
  above.
* **Compilations get grouped, unrelated albums don't.** A track flagged as
  part of a compilation, or whose album artist tag says something like
  Various Artists, joins every other track sharing that album title under
  one card labelled that way. Two different bands who both called an album
  Greatest Hits stay as two separate cards. Compilations sort alphabetically
  by album title among themselves rather than by year, since a shelf of
  unrelated compilations has no meaningful release order the way one band's
  own discography does.
* **Search only searches what the tab shows you**: album and artist names on
  Albums, playlist names on Playlists (or titles, artists and albums inside
  an open playlist), artist names on Artists, genre names on Genres, song
  titles on Songs. Each tab remembers its own search separately, so
  switching tabs never carries one tab's filter onto another, and a clear
  button appears in the box itself once something is typed - or press
  Escape - to clear it in one click. Typing clears the current list right
  away and the filtered result loads in as it settles, so a fast typist is
  never left staring at a stale list.
* **Click an album to expand it in place**, cover and full track list, right
  under the row of cards it belongs to; the rest of the grid stays where it
  is above and below. Click a different album and the expansion moves there;
  click the same one again to close it. Resizing the window keeps the
  expanded album positioned under the right row as more or fewer cards fit
  per line, and keeps it as fully visible as the window allows without ever
  scrolling its cover and first track out of view.
* **Each of the four tabs remembers its own place.** Scroll position and
  whatever you had open or selected stay put, so switching between Albums,
  Artists, Genres and Songs is a visit, not a reset.
* **Edit tags directly on the files.** Select one or more tracks, or open an
  album, and Edit Tags lets you change title, artist, album, album artist,
  genre, track and disc number, year, and compilation, on their own tab. A
  field left alone across a mixed selection is shown blank rather than
  guessed at, and only the fields you actually touch get written. Editing
  the track that's currently playing pauses it just long enough to save,
  then picks back up right where it left off. Two more tabs sit alongside
  the fields: Sorting holds the four sort-name fields described above, and
  Album Art handles the cover - see [Album Art Editing](#album-art-editing)
  below.
* **Queue tracks straight from an open album, artist or genre.** Add to
  playlist queues whatever's selected, or everything shown if nothing is.
  Add all to playlist always queues everything regardless of selection, so
  a partial selection never has to be cleared first just to grab the whole
  thing.
* **Opening an album shows its cover next to the track list**, with the
  album's name, artist and year above the tracks and the track count and
  total time below them. The cover comes from the first
  track in the album that actually carries one, so a compilation whose
  opening file happens to be untagged still gets its artwork from wherever it
  actually lives. Albums, Artists, Genres and Songs, and the background cover fill, start
  populating the moment the app launches - not on first visit to Library -
  and stay warm across everything that can change them (a rescan, a folder
  removed, a tag edit). Whatever is actually on screen is still resolved
  first if it hasn't been already; everything else fills in behind it.
* **The album's track list runs in two columns** when the window is wide
  enough and the album has six or more tracks: down the left, then on
  down the right. Each row is just number, title and length, with the
  track's artist added in grey only when it differs from the album's (so
  compilations still say who sings what). Multi-disc albums get a heading
  per disc, each disc split on its own.
* **Scanning a folder works one subfolder at a time**, and each one is
  written and made browsable the moment it finishes rather than all at once
  at the end. A rescan only re-reads a file if its modification time
  changed, and checking that is itself as concurrent as reading the files
  that do need it, so once a folder is indexed, checking it again stays
  quick even at many thousands of files on a network share.
* **Manage the folders from the Folders button**, next to the tabs. It lists
  everything currently indexed with a Remove next to each; removing asks you
  to click a second time before it does anything. It only ever touches the
  index, never the files themselves.
* **Double-click a track anywhere in the library and it keeps playing.**
  Whatever you are currently looking at becomes the active queue, in the
  order shown, starting from the track you clicked. The library stays open
  while this happens, and the currently playing track gets the same marker
  the playlist uses.
* **The playlist reads its tags from this index.** A track the library has
  already seen needs no file opened at all to show its title and artist,
  which is what makes browsing a large collection on a network share feel
  normal instead of slow.

### Album Art Editing

<img width="385" height="621" alt="image" src="https://github.com/user-attachments/assets/07b80d5a-3107-439e-91d0-3d844fd94bfb" />

A tab in the tag editor, alongside Sorting.

* Choose a file, paste one from the clipboard, or copy the current cover out - all on the original image, not a downsized copy.
* Clicking on the album cover opens a crop tool that zooms and positions it in a square viewport. Left alone, the whole image is used instead, resized to 500px on its longer side at its natural aspect ratio.

<img width="385" height="511" alt="image" src="https://github.com/user-attachments/assets/5413fd1b-70bf-4a03-b5b1-6d1366fc07af" />
 
* Applies to whichever files are open in the editor, or every track on the album if a checkbox is ticked.
* Written directly with mutagen: ID3 APIC for MP3/WAV, FLAC's native picture block, or base64 `METADATA_BLOCK_PICTURE` for OGG/Opus.

### Appearance

<img width="1846" height="1096" alt="image" src="https://github.com/user-attachments/assets/ed055991-9fbe-4d85-998e-33d1b7f33a23" />

A color-wheel button next to the mute icon opens a built-in picker - an SV square, a hue strip, hex/RGB fields, no OS dialog. Whatever is picked becomes the accent color; every other shade, the waveform, and every visualizer but Melt re-derive from it the same way the built-in red theme already shades itself. Default resets to red, Cancel reverts, OK saves and persists across restarts - and the saved color is what the app opens in from the very first frame on every launch after.
<img width="1923" height="575" alt="image" src="https://github.com/user-attachments/assets/da94a439-7a2a-4dcb-bc10-8b2990c77edd" />

### Visualizer

Double-click the cover or the waveform to swap the whole row into a live visualizer. Double-click again to cycle through five modes, then back to normal: spectrum bars, an oscilloscope trace, a tunnel, a belt, and Melt.
* **Spectrum Bars**
  
  <img width="590" height="380" alt="image" src="https://github.com/user-attachments/assets/56aaeac6-26d6-4bd1-b936-a863a2b98429" />

  <br>
* **Oscilloscope Trace**
  
  <img width="590" height="380" alt="image" src="https://github.com/user-attachments/assets/90f954d6-0064-4fe3-8237-c0b602ec55af" />

  <br>
* **Tunnel** rings pulse outward from the center, each one shaped from the raw waveform around its own circumference rather than the frequency bars, so a ring can bulge inward as easily as outward. Glowing particles drift down the tunnel, each tracking one specific frequency band for as long as it's alive.

  <img width="590" height="380" alt="image" src="https://github.com/user-attachments/assets/a9749b55-b659-400b-b52c-aaeeb463545e" />

  <br>
* **Belt** wraps the spectrum into a ring viewed in perspective, tilting and turning on its own over time, with particle trails tracing its motion.

  <img width="590" height="380" alt="image" src="https://github.com/user-attachments/assets/2e5b2d17-bf8a-4fc6-a3d6-025f6b25557c" />

  <br>
* **Melt** builds each frame by warping the one before it, so anything drawn into it gets dragged, spun or rippled into melting trails. It runs on the graphics card at close to the window's own resolution and up to 60 frames a second, with ten warp styles, seven palettes, eight waveform paths and eight shape sets, including polygons and stars that fly out from the middle. Each of those holds for a while on its own timer, then crossfades to the next. They come up in shuffled rounds, so every look gets a turn before any repeats, and the spinning warps are spread out between the calm ones. Movement follows the song's tempo: fast songs move faster and slow songs float, without jumping on every beat. Lines and shapes still react to the music directly. Without WebGL it falls back to a low-resolution version.

  <img width="590" height="380" alt="image" src="https://github.com/user-attachments/assets/81bbd75f-b6e4-4159-9785-a5fa66b9efa7" />




## Controls

| Key(s)           | Action                  |
| ---------------- | ----------------------- |
| `Space`          | Play or pause           |
| `Ctrl+Left`      | Previous track          |
| `Ctrl+Right`     | Next track              |
| `Left` / `Right` | Seek back or forward 5s |
| `Up` / `Down`    | Volume up or down 5%    |
| `Enter`          | Play the selected track |
| `Delete`         | Remove selected tracks  |
| `Ctrl+Shift+Delete` | Clear the playlist (asks first) |
| `Ctrl+A`         | Select every track in an open saved playlist |
| `/`              | Jump to the filter box  |
| `Escape`         | Clear the filter        |
| `Double-click`   | Play that track         |
| Click the speaker | Mute or unmute         |
| `Ctrl+click`     | Toggle one row          |
| `Shift+click`    | Select a run of rows    |
| `Ctrl+Shift+click` | Add a run to the selection |
| Drag a row       | Reorder the playlist, or a saved playlist in the Library |

Double-clicking the title bar maximises and restores, as it would on a normal
window. The maximise button changes to a restore glyph while maximised. Drag
any edge or corner of the window to resize it, the same as a normal window.

Selection in the library track lists follows the same rules as the playlist.
Double-clicking a row plays it and continues through the rest of whatever list
you had open, as described above. In the library, `Escape` and the filter box
clear button both clear that tab's own search specifically - see
[Library](#library).

## Working With Files On A Network Share

The player assumes your library might not be local, and avoids touching files
until it has to:

* Adding files to the playlist reads no tags up front. Tracks appear as
  filenames immediately, and the rows on screen are read first. Whatever
  capacity is left over fills in the rest of the list: while you scroll, only
  the direction you are heading; once you stop, outward from the view in both
  directions. Rows scrolling into view jump ahead of that prefetch, and
  prefetch you have scrolled past is discarded rather than spending round
  trips on rows nobody will look at.
* Adding a folder to the playlist streams the directory walk, so tracks start
  appearing within milliseconds instead of after the entire share has been
  enumerated. Indexing a folder into the Library works the same way, one
  subfolder at a time, described above.
* The Playlists tab draws from the library index, like the other tabs, and
  never waits on the share. Playlist files are recorded during a scan along
  with their song counts, then checked in the background all at once, and
  only a file that changed is read again. Opening a playlist checks which
  songs still exist with one folder listing per folder rather than one
  check per song.
* Album art for the playlist is fetched only for the track that is playing.
  Library covers are cached to local disk the first time they're resolved,
  keyed by album and artist tag - every launch after that reads the small
  cached file instead of decoding the original again, so a large library
  over a slow share only ever pays that cost once, not on every startup.
  Albums, Artists, Genres and Songs, and the cover fill, start populating the moment the app
  launches rather than waiting for a first visit to Library.
* Each song is read into memory in full before it plays, so playback never
  waits on the share partway through a song, and the next song is read
  ahead while the current one plays.
* Startup does not check that every saved path still exists.
* Every operation that can block runs on a worker thread. The interface only
  ever reads a precomputed snapshot, so a slow share cannot stall a button.

The playlist renders only its visible window, so a fifty-thousand track list
opens in about the same time as a two-thousand track one.

## Settings

Everything the app writes outside its own install folder lives in one place,
`.elysian_player` in your home folder - not the program folder, so the
executable can live anywhere, and not scattered across half a dozen separate
dot-files either.

* `settings.json` - your playlist, volume, shuffle/repeat state, saved
  library folders, and the last track and position played. Delete it to
  reset the app.
* `library.db` - a SQLite database holding the tags and file paths the
  Library index has seen, and where the playlist files in your library
  folders are, never the audio itself. Deleting it loses nothing
  but the index: the folders are remembered in settings.json and a rescan
  rebuilds it.
* `art_cache/` - resolved album covers, cached as small JPEGs, indexed by
  the database above. Deleting it loses nothing but the cache: covers just
  get decoded again the next time each one is needed.
* `instance` - a token used by the single-instance check, so double-clicking
  a track in Explorer while the player is already open hands the file to
  that copy instead of starting a second one. That check talks over a
  Windows named pipe rather than a network socket, so it never triggers a
  firewall prompt and cannot collide with another program over a port
  number.
* `player.log` - problems, rotating at 512 KB with two backups. Set
  `ELYSIAN_DEBUG=1` for debug-level detail.

If you are updating from a version older than 2.6.1.0, these used to be five
separate dot-files and a folder directly in your home directory
(`.elysian_player.json`, `.elysian_library.db`, `.elysian_art_cache`,
`.elysian_player.log` plus its rotated backups, `.elysian_player_instance`).
The first launch after updating moves each of them into the new folder
automatically - your playlist, library index, art cache and settings are
carried over, not lost.

Separately, if you are updating from a version older than 2.6.1.0 and already
have folders indexed, the next scan will take longer than usual, since a few
columns were added to the database (most recently the sort-name fields,
described under [Library](#library)) and every file needs to be read once to
fill them in. After that one pass, rescans go back to being fast - checking
whether a file needs re-reading at all is itself concurrent, not just the
reading, so this holds even for a large library on a network share.

## Installation

### Run the executable

Download `Elysian Player.exe` from the [Releases](../../releases) page and run
it. It is a single self-contained file and does not need Python installed.

It does need the **WebView2 runtime**, which is part of Windows 11 and is
installed alongside Edge on Windows 10. If the window opens blank, that is what
is missing; Microsoft distributes the Evergreen Runtime installer free.

### Run from source

This project targets **Python 3.13.12** and nothing else. The versions in
`requirements.txt` are pinned with `==` and resolved against that interpreter,
so another version pulls different wheels and is not a configuration that has
been tested.

1. Create and activate a virtual environment:
   ```sh
   py -3.13 -m venv .venv
   .\.venv\Scripts\activate
   ```
2. Install the pinned dependencies:
   ```sh
   pip install -r requirements.txt
   ```
3. Run it:
   ```sh
   python run.py
   ```

Set `ELYSIAN_DEBUG=1` before running to open DevTools alongside the window.

### Running the tests

With the virtual environment set up as above, from the repo root:

```sh
.\.venv\Scripts\python.exe -m unittest discover -s tests -t .
```

They use only the standard library's `unittest`, so there is nothing extra to
install, and they take well under a second. They cover the playlist model and
drag-to-reorder, playlist files (reading and writing `.m3u` and `.m3u8`,
missing entries, old code page files, relative paths, finding and recording
them in a scan, and keeping them when a share is offline), and the tag
writer: every editable field and cover art
round-tripped through MP3, WAV, FLAC and OGG files the tests build themselves,
the ID3 version rules, and the safety copy that undoes a failed write. Nothing
touches your real library, settings or log.

If you do not have 3.13.12, get it from
[python.org](https://www.python.org/downloads/release/python-31312/) and enable
the **py launcher** option during installation.

## Building an Executable

Double-click `BUILD_EXE.bat`. It confirms Python is exactly 3.13.12 through the
`py` launcher, wipes and rebuilds `.venv` from scratch, installs the pinned
dependencies, and produces `dist\Elysian Player.exe`.

Two things the script does deliberately:

* **Every dependency is pinned with `==`**, including the whole PyInstaller
  chain, and the venv is rebuilt on every run. A build here is the build anyone
  else gets. `pip freeze` is printed before building so a misbehaving build can
  be diffed against `requirements.txt` line by line.
* **There is no `.spec` file.** PyInstaller generates one from the command-line
  flags in the script, and the script deletes it afterwards. A tracked spec
  goes stale and silently overrides every flag set in the batch file.

The `--exclude-module` flags matter more than they look. pywebview can drive Qt
and GTK as well as the Windows backend, and PyInstaller bundles every one it can
find; excluding the unused ones is what keeps this around forty megabytes.

## Project Layout

```
run.py                     entry point
elysian/
  config.py                constants, settings path
  logs.py                  rotating log file setup
  paths.py                 path comparison, in one place
  api.py                   the bridge exposed to the frontend
  host.py                  window creation, file drop, file association
  single_instance.py       hands a file to an already-running copy
  models/                  Track, Playlist
  playback/engine.py       plays tracks from memory on miniaudio, gapless
  services/                tags, album art, waveform, library, playlist files
  web/                     index.html, style.css, js/: the interface
tests/                     unit tests (see Running the tests)
```

See [ARCHITECTURE.md](ARCHITECTURE.md) for how the frontend and backend talk
to each other, and for implementation notes worth knowing before changing
either one.

## License

MIT. See [LICENSE](LICENSE).

Built with [pywebview](https://pywebview.flowrl.com/),
[miniaudio](https://github.com/irmen/pyminiaudio),
[mutagen](https://mutagen.readthedocs.io/) and
[Pillow](https://python-pillow.org/).

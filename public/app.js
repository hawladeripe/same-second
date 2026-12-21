import { CODE_LENGTH, CODE_LETTERS, formatTime, normalizeCode, parseVideoLink } from '/shared/sync.js';
import { Connection } from './connection.js';
import { Fullscreen } from './fullscreen.js';
import { canShare, Live } from './live.js';
import { element, PeopleList } from './people.js';
import { SyncedPlayer } from './player.js';

const $ = (id) => document.getElementById(id);
const siteName = document.title; // set by the server

const codeInUrl = location.pathname.match(/^\/r\/([^/]+)\/?$/)?.[1];
showLobby(normalizeCode(codeInUrl));
if (codeInUrl && !normalizeCode(codeInUrl)) {
  $('lobby-error').textContent = 'That invite link isn’t valid. Ask for it again, or start your own room.';
}
window.addEventListener('popstate', () => location.reload());

// ---- Lobby ----

function showLobby(code) {
  $('lobby').hidden = false;
  $('name').value = recall('name');
  if (code) {
    $('lobby-lead').textContent = `You’ve been invited to room ${code}. Add your name so the others know who joined.`;
    $('start-button').textContent = 'Join room';
    $('code-form').hidden = true;
  }

  $('start-form').addEventListener('submit', (event) => {
    event.preventDefault();
    enter(code ?? randomCode());
  });

  $('code-form').addEventListener('submit', (event) => {
    event.preventDefault();
    const typed = normalizeCode($('code').value);
    if (!typed) {
      $('lobby-error').textContent = `Room codes are ${CODE_LENGTH} letters and numbers, like ${randomCode()}.`;
      return;
    }
    if ($('name').reportValidity()) enter(typed);
  });

  function enter(roomCode) {
    const name = $('name').value.trim();
    if (!name) {
      $('lobby-error').textContent = 'Add your name first.';
      return;
    }
    remember('name', name);
    if (location.pathname !== `/r/${roomCode}`) history.pushState(null, '', `/r/${roomCode}`);
    $('lobby').remove();
    startRoom(roomCode, name);
  }

  playDemo();
}

/** The three dots on the first page: they start apart, then line up once. */
function playDemo() {
  const list = new PeopleList($('demo-people'));
  const people = [
    { id: 'a', name: 'Nadia', tint: 0, drift: -1.6, state: 'playing' },
    { id: 'b', name: 'Tomás', tint: 1, drift: 0.9, state: 'playing' },
    { id: 'c', name: 'You', tint: 2, drift: -0.7, state: 'playing' },
  ];
  list.render(people);
  setTimeout(() => list.render(people.map((person) => ({ ...person, drift: 0 }))), 1400);
}

function randomCode() {
  const bytes = crypto.getRandomValues(new Uint32Array(CODE_LENGTH));
  return Array.from(bytes, (value) => CODE_LETTERS[value % CODE_LETTERS.length]).join('');
}

// ---- Room ----

function startRoom(code, name) {
  $('room').hidden = false;
  $('room-code').textContent = code;
  document.title = `Room ${code} on ${siteName}`;

  const people = new PeopleList($('people'));
  let youId = null;
  let isSeeking = false;
  let offline = false;
  const problems = new Map(); // where it came from -> what to tell the person

  const connection = new Connection({
    code,
    name,
    onStatus: (status) => {
      offline = status !== 'connected';
      showNotice();
    },
    onMessage,
  });

  const player = new SyncedPlayer({
    mountId: 'player',
    serverNow: connection.serverNow,
    send: (message) => connection.send(message),
    onProblem: (text) => setProblem('player', text),
  });

  const live = new Live({
    send: (message) => connection.send(message),
    video: $('shared'),
    onChange: refreshLive,
    onTalking: (ids) => people.setTalking(ids),
    onProblem: (text, about = 'live') => setProblem(about, text),
  });
  player.setVolume(Number(recall('volume') || 100));

  function onMessage(message) {
    switch (message.type) {
      case 'welcome':
        youId = message.you;
        $('log').replaceChildren();
        message.log.forEach(addToLog);
        onPlayback(message.playback);
        break;
      case 'playback':
        onPlayback(message.playback);
        break;
      case 'people':
        people.render(message.people, youId);
        live.setPeople(message.people);
        break;
      case 'ice':
        live.start(youId, message.iceServers);
        break;
      case 'signal':
        live.receive(message);
        break;
      case 'voice-full':
        live.leaveVoice();
        setProblem('live', message.reason);
        break;
      case 'share-taken':
        live.stopShare();
        setProblem('live', message.reason);
        break;
      case 'log':
        addToLog(message.entry);
        break;
      case 'problem':
        $('load-error').textContent = message.reason;
        break;
      case 'refused':
        setProblem('room', message.reason);
        break;
    }
  }

  function onPlayback(playback) {
    player.apply(playback);
    refreshLive();
  }

  /** Switch the screen between the YouTube video and a shared tab, and update the buttons. */
  function refreshLive() {
    const { sharer } = live;
    const isYou = sharer?.id === youId;
    $('stage').classList.toggle('is-live', Boolean(sharer));
    $('shared').hidden = !sharer;
    $('live-note').hidden = !sharer;
    $('live-note').textContent = isYou ? 'Everyone sees your tab. Play and pause it there.' : `Live from ${sharer?.name}’s tab`;
    $('empty').hidden = Boolean(sharer || player.room.videoId);
    // House lights: the page goes dark while something plays and comes up when it stops.
    document.body.classList.toggle('lights-down', Boolean(sharer || player.room.playing));

    $('voice').textContent = live.isInVoice ? 'Leave voice' : 'Join voice';
    $('voice-hint').hidden = live.isInVoice;
    $('mic').hidden = !live.isInVoice;
    $('stage').classList.toggle('in-voice', live.isInVoice);
    setIcon($('mic'), live.isMuted ? 'mic-off' : 'mic', live.isMuted ? 'Unmute your microphone' : 'Mute your microphone');
    $('share').textContent = live.isSharing ? 'Stop sharing' : 'Share a tab';
    $('share').disabled = Boolean(sharer && !isYou);
    refreshControls();
  }

  // Twice a second: correct the player, then redraw the controls.
  setInterval(() => {
    player.follow();
    refreshControls();
  }, 500);
  setInterval(() => {
    connection.send({ type: 'status', ...(live.sharer ? live.status() : player.status()) });
  }, 1000);

  // A phone pauses everything in the background, so catch up as soon as it is back.
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) player.follow();
  });

  function refreshControls() {
    const { videoId, playing } = player.room;
    const duration = player.duration();
    $('toggle').disabled = !videoId;
    setIcon($('toggle'), playing ? 'pause' : 'play', playing ? 'Pause for everyone' : 'Play for everyone');
    $('seek').disabled = !duration;
    $('seek').max = Math.floor(duration);
    $('duration').textContent = formatTime(duration);
    if (!isSeeking) showPosition(player.target());
  }

  function showPosition(seconds) {
    $('seek').value = seconds;
    $('seek').setAttribute('aria-valuetext', formatTime(seconds));
    $('time').textContent = formatTime(seconds);
  }

  function setProblem(about, text) {
    if (text) problems.set(about, text);
    else problems.delete(about);
    showNotice();
  }

  function showNotice() {
    const text = offline ? 'Connection lost. Trying to get back in…' : [...problems.values()].at(-1);
    $('notice').textContent = text ?? '';
    $('notice').hidden = !text;
  }

  // ---- Controls ----

  $('toggle').addEventListener('click', () => player.toggle());
  document.addEventListener('keydown', (event) => {
    const isFree = event.target === document.body;
    if (event.key === ' ' && isFree && player.room.videoId && !live.sharer) {
      event.preventDefault();
      player.toggle();
    }
  });

  $('seek').addEventListener('input', () => {
    isSeeking = true;
    showPosition(Number($('seek').value));
  });
  $('seek').addEventListener('change', () => {
    isSeeking = false;
    player.seekTo(Number($('seek').value));
  });

  const volume = $('volume');
  volume.value = player.volume;
  live.setVolume(player.volume);
  let volumeBeforeMute = player.volume || 100;
  const setVolume = (value) => {
    volume.value = value;
    player.setVolume(value);
    live.setVolume(value);
    remember('volume', value || volumeBeforeMute);
    setIcon($('mute'), value ? 'sound' : 'muted', value ? 'Mute, only for you' : 'Unmute, only for you');
  };
  volume.addEventListener('input', () => setVolume(Number(volume.value)));
  $('mute').addEventListener('click', () => {
    if (player.volume) {
      volumeBeforeMute = player.volume;
      setVolume(0);
    } else {
      setVolume(volumeBeforeMute);
    }
  });

  const fullscreen = new Fullscreen($('stage'), (isFull) => {
    setIcon($('fullscreen'), isFull ? 'exit-full' : 'full', isFull ? 'Leave full screen' : 'Full screen');
  });
  $('fullscreen').addEventListener('click', () => fullscreen.toggle());

  $('voice').addEventListener('click', () => (live.isInVoice ? live.leaveVoice() : live.joinVoice()));
  $('mic').addEventListener('click', () => live.toggleMute());
  $('share').addEventListener('click', () => (live.isSharing ? live.stopShare() : live.startShare()));
  if (!canShare) {
    $('share').hidden = true;
    $('share-hint').textContent = 'Not on YouTube? Someone on a computer can share a tab with the room. You can watch it here.';
  }

  // ---- Forms ----

  $('load-form').addEventListener('submit', (event) => {
    event.preventDefault();
    const link = $('link').value;
    if (!parseVideoLink(link)) {
      $('load-error').textContent = 'That doesn’t look like a YouTube link. Copy it from the address bar or the Share button.';
      return;
    }
    $('load-error').textContent = '';
    $('link').value = '';
    connection.send({ type: 'load', link });
  });

  $('chat-form').addEventListener('submit', (event) => {
    event.preventDefault();
    const text = $('chat').value.trim();
    if (!text || offline) return;
    connection.send({ type: 'chat', text });
    $('chat').value = '';
  });

  $('invite').addEventListener('click', async () => {
    const button = $('invite');
    try {
      await navigator.clipboard.writeText(location.href);
      button.textContent = 'Invite link copied';
      setTimeout(() => { button.textContent = 'Copy invite link'; }, 2000);
    } catch {
      // The clipboard only works over https or on localhost.
      window.prompt('Copy this link and send it to the others:', location.href);
    }
  });

  function addToLog(entry) {
    const log = $('log');
    const wasAtBottom = log.scrollHeight - log.scrollTop - log.clientHeight < 40;
    const item = element('li', entry.kind === 'chat' ? `tint-${entry.tint}` : 'log-event');
    if (entry.kind === 'chat') {
      item.append(element('b', '', entry.name), ' ', element('span', '', entry.text));
    } else {
      item.textContent = describeEvent(entry);
    }
    log.append(item);
    while (log.children.length > 200) log.firstChild.remove();
    if (wasAtBottom || entry.personId === youId) log.scrollTop = log.scrollHeight;
  }
}

function describeEvent({ name, action, position }) {
  switch (action) {
    case 'joined': return `${name} joined`;
    case 'left': return `${name} left`;
    case 'loaded': return `${name} loaded a new video`;
    case 'played': return `${name} pressed play at ${formatTime(position)}`;
    case 'paused': return `${name} paused at ${formatTime(position)}`;
    case 'jumped': return `${name} jumped to ${formatTime(position)}`;
    case 'ended': return 'The video ended';
    case 'voice-joined': return `${name} joined voice`;
    case 'voice-left': return `${name} left voice`;
    case 'share-started': return `${name} started sharing a tab`;
    case 'share-stopped': return `${name} stopped sharing`;
    default: return '';
  }
}

function setIcon(button, icon, label) {
  button.querySelector('use').setAttribute('href', `#icon-${icon}`);
  button.setAttribute('aria-label', label);
}

// Storage can be switched off in private windows, so never rely on it.
function remember(key, value) {
  try { localStorage.setItem(`same-second:${key}`, value); } catch { /* not important */ }
}

function recall(key) {
  try { return localStorage.getItem(`same-second:${key}`) ?? ''; } catch { return ''; }
}

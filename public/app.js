import { CODE_LENGTH, CODE_LETTERS, formatTime, normalizeCode, parseVideoLink } from '/shared/sync.js';
import { Connection } from './connection.js';
import { Fullscreen } from './fullscreen.js';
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
  let problem = null;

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
    onProblem: (text) => {
      problem = text;
      showNotice();
    },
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
        break;
      case 'log':
        addToLog(message.entry);
        break;
      case 'problem':
        $('load-error').textContent = message.reason;
        break;
      case 'refused':
        problem = message.reason;
        showNotice();
        break;
    }
  }

  function onPlayback(playback) {
    player.apply(playback);
    $('empty').hidden = Boolean(playback.videoId);
    // House lights: the page goes dark while the video plays and comes up when it stops.
    document.body.classList.toggle('lights-down', playback.playing);
    refreshControls();
  }

  // Twice a second: correct the player, then redraw the controls.
  setInterval(() => {
    player.follow();
    refreshControls();
  }, 500);
  setInterval(() => connection.send({ type: 'status', ...player.status() }), 1000);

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

  function showNotice() {
    const text = offline ? 'Connection lost. Trying to get back in…' : problem;
    $('notice').textContent = text ?? '';
    $('notice').hidden = !text;
  }

  // ---- Controls ----

  $('toggle').addEventListener('click', () => player.toggle());
  document.addEventListener('keydown', (event) => {
    const isFree = event.target === document.body;
    if (event.key === ' ' && isFree && player.room.videoId) {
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
  let volumeBeforeMute = player.volume || 100;
  const setVolume = (value) => {
    volume.value = value;
    player.setVolume(value);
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

import { matchLink } from '/shared/links.js';
import { CODE_LENGTH, CODE_LETTERS, formatTime, normalizeCode } from '/shared/sync.js';
import { Connection } from './connection.js';
import { Fullscreen } from './fullscreen.js';
import { canShare, Live } from './live.js';
import { element, PeopleList } from './people.js';
import { SyncedPlayer } from './player.js';
import { recall, remember } from './store.js';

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
    $('private-choice').hidden = true; // that is up to whoever opened the room
  }

  $('start-form').addEventListener('submit', (event) => {
    event.preventDefault();
    enter(code ?? randomCode(), !code && $('private').checked);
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

  function enter(roomCode, isPrivate = false) {
    const name = $('name').value.trim();
    if (!name) {
      $('lobby-error').textContent = 'Add your name first.';
      return;
    }
    remember('name', name);
    if (location.pathname !== `/r/${roomCode}`) history.pushState(null, '', `/r/${roomCode}`);
    $('lobby').remove();
    startRoom(roomCode, name, isPrivate);
  }

  playDemo();
}

/** The three dots on the first page: they start apart, then line up once. */
/** Tell the styles how far a slider is, so the part before the handle can be coloured. */
function fill(slider) {
  slider.style.setProperty('--at', `${(slider.value / (slider.max || 1)) * 100 || 0}%`);
}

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

function startRoom(code, name, isPrivate) {
  $('room').hidden = false;
  $('room-code').textContent = code;
  document.title = `Room ${code} on ${siteName}`;

  const people = new PeopleList($('people'), {
    onRemove: (person) => connection.send({ type: 'remove', id: person.id }),
  });
  let youId = null;
  let sites = [];
  let isSeeking = false;
  let offline = false;
  const problems = new Map(); // where it came from -> what to tell the person

  const connection = new Connection({
    code,
    name,
    isPrivate,
    onStatus: (status) => {
      offline = status !== 'connected';
      showNotice();
    },
    onMessage,
  });

  const player = new SyncedPlayer({
    screen: document.querySelector('.screen'),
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
        $('gate').hidden = true;
        $('room').hidden = false;
        $('host').hidden = true; // until the server says we are the host
        $('log').replaceChildren();
        message.log.forEach(addToLog);
        showSites(message.sites);
        onPlayback(message.playback);
        break;
      case 'playback':
        onPlayback(message.playback);
        break;
      case 'people':
        people.render(message.people, youId);
        live.setPeople(message.people);
        connection.isPrivate = message.isPrivate; // so we can say so if the server restarts
        $('room-kind').textContent = message.isPrivate ? 'Private room' : 'Room';
        break;
      case 'sites':
        showSites(message.sites);
        break;
      case 'host':
        showHostTools(message);
        break;
      case 'needs-pass':
        $('room').hidden = true;
        $('gate').hidden = false;
        $('pass-error').textContent = message.reason ?? '';
        $('pass-input').value = '';
        $('pass-input').focus();
        break;
      case 'chat-limit':
        setProblem('chat', message.reason);
        setTimeout(() => setProblem('chat', null), 6000);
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
        end(message.reason);
        break;
    }
  }

  /** Removed, blocked, or the room is full. Nothing here works any more, so clear it away. */
  function end(reason) {
    timers.forEach(clearInterval);
    live.stop();
    player.close();
    $('room').remove();
    $('gate').remove();
    document.body.classList.remove('lights-down');
    $('ended-reason').textContent = reason;
    $('ended').hidden = false;
  }

  function onPlayback(playback) {
    player.apply(playback);
    refreshLive();
  }

  /** Switch the screen between the YouTube video and a shared tab, and update the buttons. */
  function refreshLive() {
    const { sharer } = live;
    const isYou = sharer?.id === youId;
    const { source } = player.room;
    const isOwnPlayer = !sharer && !player.canSync; // a website's own player, which we can't control
    $('stage').classList.toggle('is-live', Boolean(sharer));
    $('stage').classList.toggle('no-controls', Boolean(sharer) || isOwnPlayer);
    $('shared').hidden = !sharer;
    $('live-note').hidden = !sharer && !isOwnPlayer;
    if (isOwnPlayer) $('live-note').textContent = `${source.site} can’t be synced. Count down together, then everyone presses play.`;
    else if (isYou) $('live-note').textContent = 'Everyone sees your tab. Play and pause it there.';
    else if (sharer) $('live-note').textContent = `Live from ${sharer.name}’s tab`;
    $('empty').hidden = Boolean(sharer || source);
    // House lights: the page goes dark while something plays and comes up when it stops.
    document.body.classList.toggle('lights-down', Boolean(sharer || player.room.playing));

    $('voice').textContent = live.isInVoice ? 'Leave voice' : 'Join voice';
    $('voice-hint').hidden = live.isInVoice;
    $('mic').hidden = !live.isInVoice;
    $('stage').classList.toggle('in-voice', live.isInVoice);
    setIcon($('mic'), live.isMuted ? 'mic-off' : 'mic', live.isMuted ? 'Unmute your microphone' : 'Mute your microphone');
    $('share').textContent = live.isSharing ? 'Stop sharing' : 'Share a tab';
    $('share').disabled = Boolean(sharer && !isYou);
    $('share-silent').hidden = !live.isWaitingSilently;
    refreshControls();
  }

  const timers = [
    // Twice a second: correct the player, then redraw the controls.
    setInterval(() => {
      player.follow();
      refreshControls();
    }, 500),
    setInterval(() => {
      connection.send({ type: 'status', ...(live.sharer ? live.status() : player.status()) });
    }, 1000),
  ];

  // A phone pauses everything in the background, so catch up as soon as it is back.
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) player.follow();
  });

  function refreshControls() {
    const { source, playing } = player.room;
    const duration = player.duration();
    $('toggle').disabled = !source;
    setIcon($('toggle'), playing ? 'pause' : 'play', playing ? 'Pause for everyone' : 'Play for everyone');
    $('seek').disabled = !duration;
    $('seek').max = Math.floor(duration);
    $('duration').textContent = formatTime(duration);
    if (!isSeeking) showPosition(player.target());
  }

  function showPosition(seconds) {
    $('seek').value = seconds;
    fill($('seek'));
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
    if (event.key === ' ' && isFree && player.room.source && !live.sharer) {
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
  fill(volume);
  live.setVolume(player.volume);
  let volumeBeforeMute = player.volume || 100;
  const setVolume = (value) => {
    volume.value = value;
    fill(volume);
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
  $('share-silent').addEventListener('click', () => live.shareSilently());
  if (!canShare) {
    $('share').hidden = true;
    $('share-hint').textContent = 'Website not in the list? Someone on a computer can share a tab with the room. You can watch it here.';
  }

  // ---- For the host ----

  function showHostTools({ isPrivate: isPrivateNow, pass, blocked }) {
    $('host').hidden = false;
    $('privacy').checked = isPrivateNow;
    $('privacy-hint').textContent = isPrivateNow
      ? 'Send this code to the next person you want in. It works once, then changes.'
      : 'Anyone with the link can join.';
    $('pass-box').hidden = !isPrivateNow;
    if (isPrivateNow) $('pass').textContent = `${pass.slice(0, 3)} ${pass.slice(3)}`;
    $('blocked').replaceChildren(...blocked.map((person) => {
      const item = element('li', '', `${person.name} is blocked `);
      const undo = element('button', 'link-button', 'Allow back');
      undo.addEventListener('click', () => connection.send({ type: 'unblock', id: person.id }));
      item.append(undo);
      return item;
    }));
  }

  $('privacy').addEventListener('change', () => {
    connection.send({ type: 'privacy', isPrivate: $('privacy').checked });
  });
  $('copy-pass').addEventListener('click', () => copy($('copy-pass'), $('pass').textContent, 'Code copied'));

  $('pass-form').addEventListener('submit', (event) => {
    event.preventDefault();
    connection.join($('pass-input').value);
  });

  // ---- Forms ----

  function chosenSite() {
    return sites.find((site) => site.id === $('site').value) ?? sites[0];
  }

  function showSites(list) {
    const chosen = $('site').value;
    sites = list;
    $('site').replaceChildren(...sites.map((site) => new Option(site.name, site.id)));
    if (sites.some((site) => site.id === chosen)) $('site').value = chosen;
    showExample();
  }

  function showExample() {
    const site = chosenSite();
    $('link').placeholder = site.example;
    $('site-hint').hidden = site.kind !== 'embed';
  }

  $('site').addEventListener('change', () => {
    $('load-error').textContent = '';
    showExample();
  });

  // Paste a link from another website, and the choice follows by itself.
  $('link').addEventListener('input', () => {
    const match = matchLink($('link').value, sites);
    if (!match || match.site.id === $('site').value) return;
    $('site').value = match.site.id;
    showExample();
  });

  $('load-form').addEventListener('submit', (event) => {
    event.preventDefault();
    const link = $('link').value;
    if (!matchLink(link, sites)) {
      const site = chosenSite();
      $('load-error').textContent = `That isn’t a link to a ${site.name} video. It should look like ${site.example}`;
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

  $('invite').addEventListener('click', () => copy($('invite'), location.href, 'Invite link copied'));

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

async function copy(button, text, done) {
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    window.prompt('Copy this:', text); // the clipboard only works over https or on localhost
    return;
  }
  if (button.dataset.label) return; // still showing "copied"
  button.dataset.label = button.textContent;
  button.textContent = done;
  setTimeout(() => {
    button.textContent = button.dataset.label;
    delete button.dataset.label;
  }, 2000);
}

function describeEvent({ name, action, position, site, title }) {
  switch (action) {
    case 'joined': return `${name} joined`;
    case 'left': return `${name} left`;
    case 'loaded': return title ? `${name} loaded “${title}”` : `${name} loaded a video from ${site}`;
    case 'played': return `${name} pressed play at ${formatTime(position)}`;
    case 'paused': return `${name} paused at ${formatTime(position)}`;
    case 'jumped': return `${name} jumped to ${formatTime(position)}`;
    case 'ended': return 'The video ended';
    case 'voice-joined': return `${name} joined voice`;
    case 'voice-left': return `${name} left voice`;
    case 'share-started': return `${name} started sharing a tab`;
    case 'share-stopped': return `${name} stopped sharing`;
    case 'removed': return `${name} was removed by the host`;
    case 'became-host': return `${name} is now the host`;
    case 'made-private': return `${name} made the room private`;
    case 'made-open': return `${name} opened the room to anyone with the link`;
    default: return '';
  }
}

function setIcon(button, icon, label) {
  button.querySelector('use').setAttribute('href', `#icon-${icon}`);
  button.setAttribute('aria-label', label);
}

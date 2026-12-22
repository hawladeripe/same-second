/**
 * The list of people, drawn as one track each. The line down the middle is the room's
 * time. A dot left of the line is behind, right of it is ahead.
 */
const EDGE_SECONDS = 2; // a dot at the end of its track is this far off, or more

export class PeopleList {
  constructor(container, { onRemove } = {}) {
    this.container = container;
    this.onRemove = onRemove; // (person), when the host presses the cross
    this.rows = new Map();
  }

  render(people, youId) {
    const youAreHost = people.some((person) => person.id === youId && person.isHost);
    this.container.classList.toggle('is-host', youAreHost);
    const present = new Set(people.map((person) => person.id));
    for (const [id, row] of this.rows) {
      if (present.has(id)) continue;
      row.root.remove();
      this.rows.delete(id);
    }
    // Update rows in place, so the dots glide instead of being redrawn.
    for (const person of people) {
      const row = this.rows.get(person.id) ?? this.addRow(person);
      const known = Number.isFinite(person.drift);
      const offset = known ? Math.max(-1, Math.min(1, person.drift / EDGE_SECONDS)) : 0;
      const marks = [person.isHost && 'host', person.id === youId && 'you'].filter(Boolean);
      row.name.textContent = marks.length ? `${person.name} (${marks.join(', ')})` : person.name;
      row.remove.hidden = !youAreHost || person.id === youId;
      row.dot.style.left = `${50 + offset * 50}%`;
      row.dot.classList.toggle('dot-unknown', !known);
      row.note.textContent = describe(person);
      row.mic.toggleAttribute('hidden', !person.voice || person.voice === 'off');
      row.mic.querySelector('use').setAttribute('href', person.voice === 'muted' ? '#icon-mic-off' : '#icon-mic');
      row.mic.setAttribute('aria-label', person.voice === 'muted' ? 'In voice, muted' : 'In voice');
    }
  }

  /** Light up the people who are speaking. */
  setTalking(ids) {
    for (const [id, row] of this.rows) row.root.classList.toggle('is-talking', ids.has(id));
  }

  addRow(person) {
    const root = element('div', `person tint-${person.tint}`);
    const name = element('span', 'person-name');
    const track = element('span', 'track');
    const dot = element('span', 'dot');
    const note = element('span', 'person-note');
    track.setAttribute('aria-hidden', 'true');
    track.append(dot);
    const label = element('span', 'person-label');
    const mic = createIcon('mic');
    label.append(name, mic);
    const remove = element('button', 'icon-button person-remove');
    remove.type = 'button';
    remove.title = `Remove ${person.name} and block them`;
    remove.setAttribute('aria-label', remove.title);
    remove.append(createIcon('cross'));
    remove.addEventListener('click', () => this.onRemove?.(person));
    root.append(label, track, note, remove);
    this.container.append(root);
    const row = { root, name, mic, dot, note, remove };
    this.rows.set(person.id, row);
    return row;
  }
}

function describe({ state, drift, isSharing }) {
  if (isSharing) return 'Sharing';
  if (state === 'live') return 'Live';
  if (state === 'own') return 'Own player';
  if (state === 'idle') return 'Ready';
  if (state === 'loading') return 'Loading';
  if (state === 'blocked') return 'Needs a click';
  if (state === 'failed') return 'Can’t play it';
  if (Number.isFinite(drift) && Math.abs(drift) >= 0.3) {
    return `${Math.abs(drift).toFixed(1)} s ${drift < 0 ? 'behind' : 'ahead'}`;
  }
  return state === 'paused' ? 'Paused' : 'In sync';
}

export function element(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function createIcon(name) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  const use = document.createElementNS('http://www.w3.org/2000/svg', 'use');
  svg.setAttribute('class', `person-${name}`);
  svg.setAttribute('role', 'img');
  use.setAttribute('href', `#icon-${name}`);
  svg.append(use);
  return svg;
}

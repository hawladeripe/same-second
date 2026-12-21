/**
 * The list of people, drawn as one track each. The line down the middle is the room's
 * time. A dot left of the line is behind, right of it is ahead.
 */
const EDGE_SECONDS = 2; // a dot at the end of its track is this far off, or more

export class PeopleList {
  constructor(container) {
    this.container = container;
    this.rows = new Map();
  }

  render(people, youId) {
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
      row.name.textContent = person.id === youId ? `${person.name} (you)` : person.name;
      row.dot.style.left = `${50 + offset * 50}%`;
      row.dot.classList.toggle('dot-unknown', !known);
      row.note.textContent = describe(person);
    }
  }

  addRow(person) {
    const root = element('div', `person tint-${person.tint}`);
    const name = element('span', 'person-name');
    const track = element('span', 'track');
    const dot = element('span', 'dot');
    const note = element('span', 'person-note');
    track.setAttribute('aria-hidden', 'true');
    track.append(dot);
    root.append(name, track, note);
    this.container.append(root);
    const row = { root, name, dot, note };
    this.rows.set(person.id, row);
    return row;
  }
}

function describe({ state, drift }) {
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

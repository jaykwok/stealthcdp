/** A physical key of a US keyboard, as its key events describe it. */
export interface KeyDefinition {
  code: string;
  /** windowsVirtualKeyCode, which becomes KeyboardEvent.keyCode. */
  keyCode: number;
  key: string;
  /** The key value while Shift is held. */
  shiftKey?: string;
  text?: string;
  /** KeyboardEvent.location: 1 for left, 2 for right and 3 for numpad keys; absent otherwise. */
  location?: 1 | 2 | 3;
}

const named: Record<string, KeyDefinition> = {
  Enter: { code: 'Enter', keyCode: 13, key: 'Enter', text: '\r' },
  Tab: { code: 'Tab', keyCode: 9, key: 'Tab' },
  Escape: { code: 'Escape', keyCode: 27, key: 'Escape' },
  Backspace: { code: 'Backspace', keyCode: 8, key: 'Backspace' },
  Delete: { code: 'Delete', keyCode: 46, key: 'Delete' },
  Insert: { code: 'Insert', keyCode: 45, key: 'Insert' },
  ArrowLeft: { code: 'ArrowLeft', keyCode: 37, key: 'ArrowLeft' },
  ArrowUp: { code: 'ArrowUp', keyCode: 38, key: 'ArrowUp' },
  ArrowRight: { code: 'ArrowRight', keyCode: 39, key: 'ArrowRight' },
  ArrowDown: { code: 'ArrowDown', keyCode: 40, key: 'ArrowDown' },
  Home: { code: 'Home', keyCode: 36, key: 'Home' },
  End: { code: 'End', keyCode: 35, key: 'End' },
  PageUp: { code: 'PageUp', keyCode: 33, key: 'PageUp' },
  PageDown: { code: 'PageDown', keyCode: 34, key: 'PageDown' },
  Space: { code: 'Space', keyCode: 32, key: ' ', text: ' ' },
  NumpadEnter: { code: 'NumpadEnter', keyCode: 13, key: 'Enter', text: '\r', location: 3 },
};
for (const [modifier, left, right] of [
  ['Shift', 16, 16],
  ['Control', 17, 17],
  ['Alt', 18, 18],
  ['Meta', 91, 92],
] as const) {
  named[`${modifier}Left`] = { code: `${modifier}Left`, keyCode: left, key: modifier, location: 1 };
  named[`${modifier}Right`] = {
    code: `${modifier}Right`,
    keyCode: right,
    key: modifier,
    location: 2,
  };
  named[modifier] = named[`${modifier}Left`]!;
}
for (let n = 1; n <= 12; n++) named[`F${n}`] = { code: `F${n}`, keyCode: 111 + n, key: `F${n}` };
for (let n = 0; n <= 9; n++)
  named[`Numpad${n}`] = {
    code: `Numpad${n}`,
    keyCode: 96 + n,
    key: `${n}`,
    text: `${n}`,
    location: 3,
  };
for (const [code, keyCode, key] of [
  ['NumpadMultiply', 106, '*'],
  ['NumpadAdd', 107, '+'],
  ['NumpadSubtract', 109, '-'],
  ['NumpadDecimal', 110, '.'],
  ['NumpadDivide', 111, '/'],
] as const)
  named[code] = { code, keyCode, key, text: key, location: 3 };

/** US-QWERTY printable keys as [code, keyCode, unshifted, shifted]. */
const printable: Array<[string, number, string, string]> = [
  ['Backquote', 192, '`', '~'],
  ['Minus', 189, '-', '_'],
  ['Equal', 187, '=', '+'],
  ['BracketLeft', 219, '[', '{'],
  ['BracketRight', 221, ']', '}'],
  ['Backslash', 220, '\\', '|'],
  ['Semicolon', 186, ';', ':'],
  ['Quote', 222, "'", '"'],
  ['Comma', 188, ',', '<'],
  ['Period', 190, '.', '>'],
  ['Slash', 191, '/', '?'],
];
for (let i = 0; i < 10; i++) printable.push([`Digit${i}`, 48 + i, `${i}`, ')!@#$%^&*('[i]!]);
for (const c of 'abcdefghijklmnopqrstuvwxyz') {
  const upper = c.toUpperCase();
  printable.push([`Key${upper}`, upper.charCodeAt(0), c, upper]);
}

/** A US-layout character mapped to its physical key and whether typing it requires Shift. */
export interface CharacterKey {
  readonly definition: KeyDefinition;
  readonly shift: boolean;
}

export const characters = new Map<string, CharacterKey>();
for (const [code, keyCode, key, shiftKey] of printable) {
  const definition: KeyDefinition = Object.freeze({ code, keyCode, key, shiftKey, text: key });
  characters.set(key, Object.freeze({ definition, shift: false }));
  characters.set(shiftKey, Object.freeze({ definition, shift: true }));
}
characters.set(' ', Object.freeze({ definition: Object.freeze(named.Space!), shift: false }));

/** CDP modifier bits by the key value of a modifier key, in the order shortcuts name them. */
export const modifierBits = new Map([
  ['Shift', 8],
  ['Control', 2],
  ['Alt', 1],
  ['Meta', 4],
]);

/**
 * Chrome on macOS runs editing shortcuts through AppKit key bindings, which synthetic key events
 * skip; CDP carries them as `commands`. Keys are modifiers (Shift, Control, Alt, Meta order) plus
 * the key code. Insert commands are omitted because the key event itself inserts text.
 */
export const macCommands: Record<string, string[]> = {};
for (const [shortcuts, commands] of [
  ['Backspace Shift+Backspace Control+KeyH', 'deleteBackward'],
  ['Delete Shift+Delete Control+KeyD', 'deleteForward'],
  ['Alt+Backspace', 'deleteWordBackward'],
  ['Alt+Delete', 'deleteWordForward'],
  ['Meta+Backspace', 'deleteToBeginningOfLine'],
  ['Control+KeyK', 'deleteToEndOfParagraph'],
  ['Escape', 'cancelOperation'],
  ['ArrowUp Control+KeyP', 'moveUp'],
  ['ArrowDown Control+KeyN', 'moveDown'],
  ['ArrowLeft Control+KeyB', 'moveLeft'],
  ['ArrowRight Control+KeyF', 'moveRight'],
  ['Shift+ArrowUp Shift+Control+KeyP', 'moveUpAndModifySelection'],
  ['Shift+ArrowDown Shift+Control+KeyN', 'moveDownAndModifySelection'],
  ['Shift+ArrowLeft Shift+Control+KeyB', 'moveLeftAndModifySelection'],
  ['Shift+ArrowRight Shift+Control+KeyF', 'moveRightAndModifySelection'],
  ['Alt+ArrowLeft', 'moveWordLeft'],
  ['Alt+ArrowRight', 'moveWordRight'],
  ['Shift+Alt+ArrowLeft', 'moveWordLeftAndModifySelection'],
  ['Shift+Alt+ArrowRight', 'moveWordRightAndModifySelection'],
  ['Alt+ArrowUp', 'moveBackward moveToBeginningOfParagraph'],
  ['Alt+ArrowDown', 'moveForward moveToEndOfParagraph'],
  ['Shift+Alt+ArrowUp', 'moveParagraphBackwardAndModifySelection'],
  ['Shift+Alt+ArrowDown', 'moveParagraphForwardAndModifySelection'],
  ['Control+KeyA', 'moveToBeginningOfParagraph'],
  ['Control+KeyE', 'moveToEndOfParagraph'],
  ['Shift+Control+KeyA', 'moveToBeginningOfParagraphAndModifySelection'],
  ['Shift+Control+KeyE', 'moveToEndOfParagraphAndModifySelection'],
  ['Meta+ArrowLeft Control+ArrowLeft', 'moveToLeftEndOfLine'],
  ['Meta+ArrowRight Control+ArrowRight', 'moveToRightEndOfLine'],
  ['Shift+Meta+ArrowLeft Shift+Control+ArrowLeft', 'moveToLeftEndOfLineAndModifySelection'],
  ['Shift+Meta+ArrowRight Shift+Control+ArrowRight', 'moveToRightEndOfLineAndModifySelection'],
  ['Meta+ArrowUp', 'moveToBeginningOfDocument'],
  ['Meta+ArrowDown', 'moveToEndOfDocument'],
  ['Shift+Meta+ArrowUp Shift+Home', 'moveToBeginningOfDocumentAndModifySelection'],
  ['Shift+Meta+ArrowDown Shift+End', 'moveToEndOfDocumentAndModifySelection'],
  ['Home', 'scrollToBeginningOfDocument'],
  ['End', 'scrollToEndOfDocument'],
  ['PageUp Control+ArrowUp', 'scrollPageUp'],
  ['PageDown Control+ArrowDown', 'scrollPageDown'],
  ['Shift+PageUp', 'pageUpAndModifySelection'],
  ['Shift+PageDown', 'pageDownAndModifySelection'],
  ['Control+KeyT', 'transpose'],
  ['Control+KeyY', 'yank'],
  ['Meta+KeyA', 'selectAll'],
  ['Meta+KeyC', 'copy'],
  ['Meta+KeyX', 'cut'],
  ['Meta+KeyV', 'paste'],
  ['Meta+KeyZ', 'undo'],
  ['Shift+Meta+KeyZ', 'redo'],
] as const) {
  for (const shortcut of shortcuts.split(' ')) macCommands[shortcut] = commands.split(' ');
}

/** Lowercase digraphs whose presses human typing can overlap. */
export const ROLLOVER = new Set(['th', 'he', 'in', 'er']);

/** Resolves a named key or a US-layout character to its CDP key definition. */
export function keyDefinition(key: string): KeyDefinition {
  const definition =
    (Object.hasOwn(named, key) ? named[key] : undefined) ?? characters.get(key)?.definition;
  if (!definition) {
    throw new TypeError(`Unsupported physical key ${key}; use insertText() for Unicode`);
  }
  return definition;
}

/**
 * Resolves a single US-layout character that `Keyboard.type()` types with physical keys, along
 * with whether Shift is required. Returns `undefined` for strings typed via `Input.insertText`
 * (such as newlines, tabs, non-ASCII characters, or multi-character strings).
 */
export function characterKey(char: string): CharacterKey | undefined {
  return characters.get(char);
}

/**
 * Whether `Keyboard.type()` requires Shift to type `char` as a physical US-layout key.
 * Returns `false` for unshifted keys and for strings typed via `Input.insertText`.
 */
export function requiresShift(char: string): boolean {
  return characters.get(char)?.shift ?? false;
}

/** Splits "Control+Shift+a" style chords; a trailing "+" key is written as "Shift++". */
export function parseChord(chord: string): string[] {
  if (chord === '+') return ['+'];
  if (chord.endsWith('++')) return [...chord.slice(0, -2).split('+'), '+'];
  return chord.split('+');
}

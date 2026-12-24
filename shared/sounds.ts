/**
 * Built-in alert sounds. These are synthesised in the browser with WebAudio (see
 * src/lib/sounds.ts), so they need no audio files. Custom sounds are uploaded by users
 * and referenced by their slug.
 */
export interface BuiltinSound {
  slug: string;
  name: string;
  description: string;
}

export const BUILTIN_SOUNDS: BuiltinSound[] = [
  { slug: "flare", name: "Flare", description: "Bright two-note rise (default)" },
  { slug: "chime", name: "Chime", description: "Soft bell chord" },
  { slug: "blip", name: "Blip", description: "Short single blip" },
  { slug: "pulse", name: "Pulse", description: "Three quick pulses" },
  { slug: "cascade", name: "Cascade", description: "Falling arpeggio" },
  { slug: "klaxon", name: "Klaxon", description: "Insistent alarm, good for urgent alerts" },
  { slug: "siren", name: "Siren", description: "Rising and falling sweep" },
  { slug: "none", name: "None (silent)", description: "No sound" },
];

export const DEFAULT_SOUND = "flare";

export const BUILTIN_SOUND_SLUGS = new Set(BUILTIN_SOUNDS.map((s) => s.slug));

/**
 * Pushover's built-in sounds and the closest Flare sound, for tools that send to the
 * Pushover-compatible endpoint. "siren" and "none" exist in both and need no entry.
 */
export const PUSHOVER_SOUNDS: Record<string, string> = {
  pushover: "flare",
  bike: "chime",
  bugle: "flare",
  cashregister: "chime",
  classical: "cascade",
  cosmic: "cascade",
  falling: "cascade",
  gamelan: "chime",
  incoming: "pulse",
  intermission: "chime",
  magic: "cascade",
  mechanical: "blip",
  pianobar: "cascade",
  spacealarm: "klaxon",
  tugboat: "klaxon",
  alien: "siren",
  climb: "siren",
  persistent: "klaxon",
  echo: "pulse",
  updown: "siren",
  vibrate: "none",
};

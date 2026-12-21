// @ts-nocheck
// The name an UNNAMED session takes from the ODD it writes to.
//
// Session identity owns the name: once a session has one — because the identity tool
// declared a subject, because a human renamed it, or because this module named it on an
// earlier write — nothing here replaces it. That is the whole guard, and it is why the
// seeding happens at most ONCE per session: the name we set is the latch the next write
// reads.
//
// What it never does: it reads no file, runs no child, and reaches no tool. The ODD name
// arrives from lib/odd-panel/odd-session.ts's own registration rule (`write`/`edit` landing on
// `odd/tasks/<name>.md`), so this module cannot invent an ODD the rail would not show,
// and it adds no second tool-argument parser.

// The identity tool's own subject limit, mirrored here: a longer name is cut, never
// rejected — the ODD exists whether or not its name fits.
const MAX_SUBJECT = 120;

// `file-card-heading` -> `File card heading`: sentence case with the separators read as
// spaces, the shape the identity tool's subjects use. A value that is not a usable name
// answers null instead of throwing.
function humanizeOddName(name) {
  if (typeof name !== "string") return null;
  const folded = name
    .trim()
    .replace(/[-_.]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (folded === "") return null;
  // Code points, not UTF-16 units: the cap is the identity tool's own (`Array.from`), and
  // a first letter outside the basic plane uppercases only when it is read whole.
  const letters = Array.from(folded.toLowerCase());
  const subject = letters.slice(0, MAX_SUBJECT).join("").trimEnd();
  if (subject === "") return null;
  return Array.from(subject)[0].toUpperCase() + Array.from(subject).slice(1).join("");
}

// The name to set, or null when nothing may be set. An existing name always wins,
// whatever it looks like; only a session that reports no name at all takes the ODD's.
// A call that named no ODD has nothing to offer.
function autoIdentityName(sessionName, oddName) {
  if (typeof sessionName === "string" && sessionName.trim() !== "") return null;
  return humanizeOddName(oddName);
}

export { autoIdentityName, humanizeOddName, MAX_SUBJECT };

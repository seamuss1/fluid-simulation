// The gas of gas-core.js on the GPU: the same hard discs in the same tube, by
// the hundred thousand or the million. Every collision is still an event
// between two particular discs; nothing here is a statistical shortcut.
//
// Shared with GasTube, same meaning and units:
//   step(dt), setTarget(count), setSize(size), setEnd(kind), setColliding(on),
//   pistonX, pistonSpeed, balls, colliding, cooling, tolerance, count, target,
//   settled, size, sizeInUse, density, diameter, packing, stiffness, energy,
//   temperature, collisions, collisionRate, freePath, theorySpeed, endX,
//   endSpeed, endLoad, substeps, countAlong(all, marked, binWidth), random()
// Instead of access to single molecules:
//   retireMarks()             the marks of the latest push start to fade
//   ageMarks(dt, turnover)    call once per tick; turnover = share per second
//                             that loses its mark at random (steady tone)
//   latest, takeReports()     what came back from the GPU, one entry per tick
//   filled                    how much of the wanted gas is there already, 1 for all
//   draw(frame, target)       the molecules, over whatever is there already
//   dispose()
// The option `from` makes it go on with the gas of a GasTube.
// To keep the page responsive:
//   await GasTubeGpu.prepare(glx)   compiles everything beforehand
//   GasTubeGpu.limit(glx, options)  the most molecules there is room for, also
//                             within a budget of `bytes`; where they do not fit
//                             constructor, setTarget, setSize and setEnd throw,
//                             and a tube that exists already goes on as it was
//   ready                     false while the GPU is behind: leave out the tick
//                             and the picture, step() would hold up the page
//   patience                  how many times the slices of a gas at rest a hot
//                             one may take; Infinity when time does not matter
//   begin(dt), advance(n)     one tick in parts
//   await stepGently(dt)      a whole one, for as long as it takes; afterwards
//                             its report is here
// Measured values arrive a few ticks late, `latest.tick` says from when; endX
// of a loose plate is reckoned forward from there, for drawing. What steers the
// gas is taken from the GPU itself or from exactly LAG ticks ago, so a run
// repeats exactly.
//
// How a slice of a tick works:
//   1. every molecule writes its number into a table of small cells;
//   2. it searches the cells around it for the disc it will touch first;
//   3. where two chose each other they collide, at the moment of contact, and
//      note the time. Then all choose again among those near them, not before
//      their own last contact, and so on for a few rounds;
//   4. everybody flies to the end of the slice; walls, piston and balls act.
// Both partners compute the same exchange, so energy and momentum are kept to
// rounding. Who is not found, or not chosen back, meets its partner a slice
// later. Molecules are sorted by place once per tick to keep memory access
// local.

import {
  MARK_FADE, MAX_FLIGHT, MAX_SPEED, OPEN_MARGIN, PLATE_MASS, PLATE_RATE, PLATE_TRAVEL, SLICE_LENGTH, SLICE_MEMORY, STRAYED,
  compressibility, discDiameter, kickSpeed, meanFreePath, packing, soundSpeed,
} from "./gas-core.js";
import { HEAD, compile, idle, programOf, wholePicture } from "./gas-gpu-programs.js";
import { GasView, VIEW_PROGRAMS } from "./gas-gpu-view.js";
import { createRandom } from "./gl.js";

const MAX_BALLS = 8;

const QUARTER = 0.9; // of a cell, in diameters: rarely room for two discs in a thin gas ...
const CROWDED = 0.15; // ... but when discs cover more of the tube than this ...
const SMALL_QUARTER = 0.7; // ... only this small there never is
const AROUND = 36; // molecules looked at in a search; too few would let squeezed discs overlap
const ROUNDS = 3; // of choosing and colliding in a slice
const BORDER = 3; // empty cells around the table
const FOLD_BITS = 13; // tables wider than 8192 cells continue further down
const WIDTH_BITS = 10; // the state textures are 1024 wide
const WIDTH = 1 << WIDTH_BITS;
const BLOCK = 32; // molecules are stored in square blocks, by place
const MAX_MOLECULES = 2 ** 24 - 1; // numbers a 32-bit float can tell apart
const MAX_BYTES = 1.2 * 2 ** 30; // of one texture; Chrome refuses more than 1.25 GB
const LOG = 32; // reports kept on the GPU
const LAG = 8;
const LEAD = 3; // ticks the GPU may be behind before a live scene should wait
const FLIGHT = 1.4; // diameters a molecule may fly per slice, or it would leave the cells it searches
const EXTRA = 3; // texels in a report after the columns
const STRIPS = 16; // squares added up at a time

// Columns of the report. A long tube has more of them, not wider ones.
const mostColumns = (length) => Math.min(4000, Math.round(180 * length));

// A molecule is (x, y, vx, vy). x and y are never negative, so their signs are
// free to carry the mark. x = 0 means nobody is there.
const COMMON = `
uniform vec2 uGrid;  // cells per unit length, table rows per fold
ivec2 texelOf(int molecule) { return ivec2(molecule & ${WIDTH - 1}, molecule >> ${WIDTH_BITS}); }
int moleculeAt(ivec2 t) { return (t.y << ${WIDTH_BITS}) + t.x; }
ivec2 cellOf(vec2 p) { return ivec2(floor(abs(p) * uGrid.x)) + ${BORDER}; }
ivec2 cellTexel(ivec2 c) { return ivec2(c.x & ${(1 << FOLD_BITS) - 1}, c.y + (c.x >> ${FOLD_BITS}) * int(uGrid.y)); }
`;

// Places in the sorted order run block by block, in a Z curve within a block.
const RANK = `
int rankOf(ivec2 t) {
  uvec2 m = uvec2(t & ${BLOCK - 1});
  m = (m | (m << 4u)) & 0x10Fu;
  m = (m | (m << 2u)) & 0x133u;
  m = (m | (m << 1u)) & 0x155u;
  ivec2 block = t / ${BLOCK};
  return ((block.y * ${WIDTH / BLOCK} + block.x) << 10) | int(m.x | (m.y << 1u));
}
`;

// Random numbers that depend on nothing but their arguments (PCG3D).
const RANDOM = `
vec3 random(int a, int b, int c) {
  uvec3 v = uvec3(a, b, c) * 1664525u + 1013904223u;
  v.x += v.y * v.z; v.y += v.z * v.x; v.z += v.x * v.y;
  v ^= v >> 16u;
  v.x += v.y * v.z; v.y += v.z * v.x; v.z += v.x * v.y;
  return vec3(v >> 8u) / 16777216.0;
}
vec2 gauss(vec2 u) { return sqrt(-2.0 * log(1.0 - u.x)) * vec2(cos(6.2831853 * u.y), sin(6.2831853 * u.y)); }
`;

// ------------------------------------------------------------- population

// Place number n in a gas at rest: evenly spread, shaken as far as nobody overlaps.
const SPREAD = `
uniform vec4 uRoom;     // corner and size of the space for centres
uniform ivec2 uPlaces;  // how many, in how many rows
vec2 spread(int n, float diameter, int seed) {
  int columns = (uPlaces.x + uPlaces.y - 1) / uPlaces.y;
  int row = n / columns;
  vec2 pitch = uRoom.zw / vec2(row == uPlaces.y - 1 ? uPlaces.x - columns * (uPlaces.y - 1) : columns, uPlaces.y);
  vec2 shake = max(pitch - diameter, 0.3 * pitch);
  return uRoom.xy + pitch * (vec2(n - row * columns, row) + 0.5) + shake * (random(n, seed, 1).xy - 0.5);
}`;

const FILL = `${HEAD}${RANK}${RANDOM}${SPREAD}
uniform int uSeed;
uniform float uThermal, uDiameter;
out vec4 molecule;
void main() {
  int n = rankOf(ivec2(gl_FragCoord.xy));
  molecule = n < uPlaces.x ? vec4(spread(n, uDiameter, uSeed), uThermal * gauss(random(n, uSeed, 2).xy)) : vec4(0.0);
}`;

// Once per tick, right after sorting, when all free places are at the end.
// Changes the number of molecules and what their marks mean. It knows how many
// there are at this moment; the numbers that JavaScript has are older.
const SETTLE = `${HEAD}${RANK}${RANDOM}${SPREAD}
uniform sampler2D uState, uWorld, uKnown, uStray;  // the last two count who is there
uniform ivec2 uKnownTop, uStrayTop;
uniform int uSeed, uTarget, uSlack, uEntering;  // uSlack: so many may be missing, and any number too many
uniform int uAtOnce;  // all that are too many go now, not a few per cent
uniform vec2 uInside; // piston, disc radius
uniform vec4 uEntry;  // open end, thermal speed, tick, everything beyond goes
uniform vec4 uTags;   // what the marks (none, fresh, fading 1, fading 2) turn into
uniform float uTurnover;
uniform float uRenew;   // share that gets a fresh random speed
out vec4 molecule;
const vec2 SIGNS[4] = vec2[4](vec2(1.0), vec2(-1.0, 1.0), vec2(1.0, -1.0), vec2(-1.0));
void main() {
  ivec2 here = ivec2(gl_FragCoord.xy);
  int rank = rankOf(here);
  int live = int(dot(texelFetch(uKnown, uKnownTop, 0) + texelFetch(uStray, uStrayTop, 0), vec4(1.0)));
  int missing = uTarget - live - uPlaces.x;
  int some = max(6, live / 10);
  molecule = texelFetch(uState, here, 0);
  if (molecule.x != 0.0) {
    // Spread evenly over the order, which is the order of places.
    int gone = missing >= 0 || uSlack > 0 ? 0 : uAtOnce == 1 ? -missing : min(-missing, some);
    vec2 steps = floor(vec2(rank, rank + 1) * (float(gone) / float(live)) + random(uSeed, 0, 6).x);
    if (abs(molecule.x) > uEntry.w || steps.y > steps.x) {
      molecule = vec4(0.0);
      return;
    }
    int tag = int(molecule.x < 0.0) + 2 * int(molecule.y < 0.0);
    if (tag == 1 && uTurnover > 0.0 && random(rank, uSeed, 3).x < uTurnover) tag = 0;
    if (uRenew > 0.0 && random(rank, uSeed, 7).x < uRenew) {
      molecule.zw = uEntry.y * gauss(random(rank, uSeed, 8).xy);
      tag = 0;
    }
    molecule.xy = abs(molecule.xy) * SIGNS[int(uTags[tag])];
    return;
  }
  int fresh = rank - live;
  int born = missing > uSlack ? min(missing, some) : 0;
  if (fresh < 0 || fresh >= uPlaces.x + born + uEntering) return;
  molecule.zw = uEntry.y * gauss(random(rank, uSeed, 5).xy);
  // First the gas outside an end that has just been opened.
  if (fresh < uPlaces.x) {
    molecule.xy = spread(fresh, 2.0 * uInside.y, uSeed);
    return;
  }
  vec3 a = random(rank, uSeed, 4);
  float left = uInside.x + uInside.y;
  float right = texelFetch(uWorld, ivec2(0), 0).x - uInside.y;
  molecule.xy = mix(vec2(left, uInside.y), vec2(max(left, right), 1.0 - uInside.y), a.xy);
  if (fresh < uPlaces.x + born) return;
  // Fast ones cross a line more often, hence the square root. Some have just come
  // in, the others will during this tick; with this share as much gas stays in
  // the tube as in GasTube, which lets them in more often.
  molecule.z = -uEntry.y * sqrt(-2.0 * log(1.0 - a.x));
  molecule.x = uEntry.x + molecule.z * uEntry.z * (a.z - 0.4);
}`;

// -------------------------------------------------------- cells and sorting

// One cell holds four numbers, one per quarter. A line is drawn from one
// molecule to the next in the list, which is close by, and only its two ends
// are kept: half as much to set up as a point for each, and much quicker.
const TABLE_VERTEX = `${HEAD}${COMMON}
uniform sampler2D uState;
uniform vec2 uTable;
uniform int uPoints;  // plain points instead, one per molecule
out vec4 vOne, vOther;  // cell, quarter, number; the same at both ends
vec4 entry(int n, vec2 p) {
  vec2 quarter = step(0.5, fract(abs(p) * uGrid.x));
  return vec4(vec2(cellTexel(cellOf(p))) + 0.5, quarter.x + 2.0 * quarter.y, n + 1);
}
void main() {
  int n = uPoints == 1 ? gl_VertexID : gl_VertexID & ~1;
  int next = uPoints == 1 ? n : n + 1;
  vec4 a = texelFetch(uState, texelOf(n), 0);
  vec4 b = texelFetch(uState, texelOf(next), 0);
  vOne = entry(n, a.xy);
  vOther = entry(next, b.xy);
  if (a.x == 0.0) vOne = vOther;
  if (b.x == 0.0) vOther = vOne;
  // A pixel counts as crossed once the line leaves it, so go a little beyond.
  vec2 way = vOther.xy - vOne.xy;
  float far = max(abs(way.x), abs(way.y));
  vec2 beyond = far == 0.0 ? vec2(0.45, 0.35) : way * (0.55 / far);
  vec2 at = uPoints == 1 || (gl_VertexID & 1) == 0 ? vOne.xy : vOther.xy + beyond;
  gl_Position = a.x == 0.0 && b.x == 0.0 ? vec4(2.0, 2.0, 0.0, 1.0) : vec4(at / uTable * 2.0 - 1.0, 0.0, 1.0);
  gl_PointSize = 1.0;
}`;

const TABLE = `${HEAD}
in vec4 vOne, vOther;
out vec4 numbers;
vec4 place(vec4 entry) {
  vec2 off = abs(gl_FragCoord.xy - entry.xy);
  return max(off.x, off.y) < 0.25 ? entry.w * vec4(lessThan(abs(vec4(0.0, 1.0, 2.0, 3.0) - entry.z), vec4(0.5))) : vec4(0.0);
}
void main() {
  numbers = max(place(vOne), place(vOther));
  if (numbers == vec4(0.0)) discard;
}`;

// Counting pyramid over the table: a texel holds the counts of its four
// children, and at the top stands the total.
const COUNT = `${HEAD}
uniform sampler2D uSource;
uniform vec4 uFrom, uTo;  // corner and size of both levels
uniform int uNumbers;     // the source is the table itself
out vec4 counts;
float at(ivec2 p) {
  if (p.x >= int(uFrom.z) || p.y >= int(uFrom.w)) return 0.0;
  vec4 value = texelFetch(uSource, ivec2(uFrom.xy) + p, 0);
  return dot(uNumbers == 1 ? sign(value) : value, vec4(1.0));
}
void main() {
  ivec2 p = (ivec2(gl_FragCoord.xy) - ivec2(uTo.xy)) * 2;
  counts = vec4(at(p), at(p + ivec2(1, 0)), at(p + ivec2(0, 1)), at(p + 1));
}`;

// Second pyramid: those who are not in the table because somebody else took
// their place there. Its first level.
const STRAY = `${HEAD}${COMMON}
uniform sampler2D uState, uCells;
out vec4 counts;
float at(ivec2 t) {
  vec4 m = texelFetch(uState, t, 0);
  if (m.x == 0.0) return 0.0;
  vec4 numbers = texelFetch(uCells, cellTexel(cellOf(m.xy)), 0);
  return any(equal(numbers, vec4(moleculeAt(t) + 1))) ? 0.0 : 1.0;
}
void main() {
  ivec2 p = ivec2(gl_FragCoord.xy) * 2;
  counts = vec4(at(p), at(p + ivec2(1, 0)), at(p + ivec2(0, 1)), at(p + 1));
}`;

// Place n of the new order goes to the n-th molecule in the table, found by
// walking down the pyramid; after those come the strays, then free places.
const SORT = `${HEAD}${COMMON}${RANK}
uniform sampler2D uState, uCells, uKnownEven, uKnownOdd, uStrayEven, uStrayOdd;
uniform vec4 uKnownLevels[16], uStrayLevels[16];
uniform int uKnownDepth, uStrayDepth;
out vec4 molecule;
int pick(vec4 counts, inout int rank) {
  ivec4 c = ivec4(counts);
  if (rank < c.x) return 0;
  rank -= c.x;
  if (rank < c.y) return 1;
  rank -= c.y;
  if (rank < c.z) return 2;
  rank -= c.z;
  return 3;
}
vec4 known(int level, ivec2 p) {
  p += ivec2(uKnownLevels[level].xy);
  return (level & 1) == 0 ? texelFetch(uKnownEven, p, 0) : texelFetch(uKnownOdd, p, 0);
}
vec4 stray(int level, ivec2 p) {
  p += ivec2(uStrayLevels[level].xy);
  return (level & 1) == 0 ? texelFetch(uStrayEven, p, 0) : texelFetch(uStrayOdd, p, 0);
}
void main() {
  int rank = rankOf(ivec2(gl_FragCoord.xy));
  molecule = vec4(0.0);
  ivec2 p = ivec2(0);
  int total = int(dot(known(uKnownDepth, p), vec4(1.0)));
  if (rank < total) {
    for (int level = uKnownDepth; level >= 0; level--) {
      int child = pick(known(level, p), rank);
      p = p * 2 + ivec2(child & 1, child >> 1);
    }
    vec4 numbers = texelFetch(uCells, p, 0);
    molecule = texelFetch(uState, texelOf(int(numbers[pick(sign(numbers), rank)]) - 1), 0);
    return;
  }
  rank -= total;
  if (rank >= int(dot(stray(uStrayDepth, p), vec4(1.0)))) return;
  for (int level = uStrayDepth; level >= 0; level--) {
    int child = pick(stray(level, p), rank);
    p = p * 2 + ivec2(child & 1, child >> 1);
  }
  molecule = texelFetch(uState, p, 0);
}`;

// --------------------------------------------------------------- collisions

// Moment within the slice at which two discs touch; its end if they do not.
// Discs that overlap already and still approach part at once: a late contact.
const MEET = `
uniform float uDiameter, uSlice;
float meet(vec2 r, vec2 v, float from, out bool late) {
  late = false;
  float b = dot(r, v);
  float gap = dot(r, r) - uDiameter * uDiameter;
  if (b >= 0.0 || gap + 2.0 * b * (uSlice - from) >= 0.0) return uSlice;
  if (gap <= 0.0) {
    late = true;
    return from;
  }
  float root = b * b - dot(v, v) * gap;
  return root < 0.0 ? uSlice : from + gap / (sqrt(root) - b);
}
// The choice is (partner, moment), a late partner with a minus sign.
void consider(inout vec2 choice, int partner, float t, bool late) {
  if (t < choice.y || (t == choice.y && t < uSlice && partner < int(abs(choice.x)))) choice = vec2(late ? -partner : partner, t);
}`;

// First round: looks through span x span cells and remembers up to eight
// molecules that could be met in this slice, whatever happens before.
const search = (span) => `${HEAD}${COMMON}${MEET}
uniform sampler2D uState, uCells;
layout(location = 0) out vec2 choice;
layout(location = 1) out vec4 near;
layout(location = 2) out vec4 more;
void main() {
  ivec2 here = ivec2(gl_FragCoord.xy);
  vec4 m = texelFetch(uState, here, 0);
  choice = vec2(0.0, uSlice);
  near = more = vec4(0.0);
  if (m.x == 0.0) return;
  m.xy = abs(m.xy);
  int me = moleculeAt(here) + 1;
  ivec2 corner = ivec2(floor(m.xy * uGrid.x - ${((span - 1) / 2).toFixed(1)})) + ${BORDER};
  // First who is around, then what they do: pixels are worked on in groups,
  // and this way they wait for each other much less.
  int around[${AROUND}];
  int count = 0;
  for (int j = 0; j < ${span}; j++) {
    for (int i = 0; i < ${span}; i++) {${span > 4 ? `
      if ((i == 0 || i == ${span - 1}) && (j == 0 || j == ${span - 1})) continue; // too far` : ""}
      ivec4 numbers = ivec4(texelFetch(uCells, cellTexel(corner + ivec2(i, j)), 0));
      if (numbers == ivec4(0)) continue;
      if (numbers.x != 0 && numbers.x != me && count < ${AROUND}) around[count++] = numbers.x;
      if (numbers.y != 0 && numbers.y != me && count < ${AROUND}) around[count++] = numbers.y;
      if (numbers.z != 0 && numbers.z != me && count < ${AROUND}) around[count++] = numbers.z;
      if (numbers.w != 0 && numbers.w != me && count < ${AROUND}) around[count++] = numbers.w;
    }
  }
  float gaps[8];
  float list[8];
  int kept = 0;
  float own = uDiameter + length(m.zw) * uSlice;
  for (int k = 0; k < count; k++) {
    vec4 other = texelFetch(uState, texelOf(around[k] - 1), 0);
    vec2 r = abs(other.xy) - m.xy;
    float reach = own + length(other.zw) * uSlice;
    float gap = dot(r, r);
    if (gap >= reach * reach) continue;
    // Of more than eight the nearest stay. Any other rule would favour one
    // side, and waves would travel faster one way than the other.
    int slot = kept;
    if (kept == 8) {
      slot = 0;
      for (int n = 1; n < 8; n++) if (gaps[n] > gaps[slot]) slot = n;
    } else gaps[kept++] = 1e9;
    if (gap < gaps[slot]) {
      gaps[slot] = gap;
      list[slot] = float(around[k]);
    }
    bool late;
    float t = meet(r, other.zw - m.zw, 0.0, late);
    consider(choice, around[k], t, late);
  }
  for (int n = kept; n < 8; n++) list[n] = 0.0;
  near = vec4(list[0], list[1], list[2], list[3]);
  more = vec4(list[4], list[5], list[6], list[7]);
}`;

// Later rounds. A position is where the molecule would have been at the start
// of the slice had it always flown as it does now, valid from its clock on.
const AGAIN = `${HEAD}${COMMON}${MEET}
uniform sampler2D uState, uClock, uNear, uMore;
out vec2 choice;
void main() {
  ivec2 here = ivec2(gl_FragCoord.xy);
  vec4 list = texelFetch(uNear, here, 0);
  choice = vec2(0.0, uSlice);
  if (list.x == 0.0) return;
  vec4 m = texelFetch(uState, here, 0);
  float clock = texelFetch(uClock, here, 0).x;
  for (int k = 0; k < 8; k++) {
    if (k == 4) list = texelFetch(uMore, here, 0);
    int partner = int(list[k & 3]);
    if (partner == 0) return;
    ivec2 there = texelOf(partner - 1);
    vec4 other = texelFetch(uState, there, 0);
    vec2 v = other.zw - m.zw;
    float from = max(clock, texelFetch(uClock, there, 0).x);
    bool late;
    float t = meet(abs(other.xy) - abs(m.xy) + v * from, v, from, late);
    consider(choice, partner, t, late);
  }
}`;

// Equal discs swap their speeds along the line between the centres. In the
// last round of a slice everybody then flies on to its end.
const exchange = (last) => `${HEAD}${COMMON}
uniform sampler2D uState, uClock, uChoice;
uniform float uFirst;  // slice of a tick: contacts are counted from zero
${last ? `
uniform sampler2D uWorld, uWarmth;
uniform float uSlice;
uniform vec4 uPiston;  // place at the end of the slice, speed, whether it marks
uniform vec4 uWalls;   // disc radius, speed limit, plate's share of a kick, solid far end
uniform vec3 uCooling; // strength in this tick, 1 / wanted temperature, columns per unit length
uniform int uBallCount;
uniform vec4 uBalls[${MAX_BALLS}];       // centre, radius, whether it marks
uniform vec4 uBallSpeeds[${MAX_BALLS}];  // velocity, growth
` : ""}
layout(location = 0) out vec4 molecule;
layout(location = 1) out vec2 clock;  // last contact; contacts in this tick + late ones / 16
void main() {
  ivec2 here = ivec2(gl_FragCoord.xy);
  molecule = texelFetch(uState, here, 0);
  clock = uFirst > 0.0 ? vec2(0.0) : texelFetch(uClock, here, 0).xy;
  if (molecule.x == 0.0) return;
  vec2 mark = sign(molecule.xy);
  vec2 x = abs(molecule.xy);
  vec2 v = molecule.zw;
  vec2 choice = texelFetch(uChoice, here, 0).xy;
  if (choice.x != 0.0) {
    ivec2 there = texelOf(int(abs(choice.x)) - 1);
    if (int(abs(texelFetch(uChoice, there, 0).x)) == moleculeAt(here) + 1) {
      vec4 other = texelFetch(uState, there, 0);
      vec2 dv = other.zw - v;
      vec2 r = abs(other.xy) - x + dv * choice.y;
      vec2 kick = r * (dot(dv, r) / max(dot(r, r), 1e-30));
      v += kick;
      x -= kick * choice.y;
      clock = vec2(choice.y, clock.y + (choice.x < 0.0 ? 1.0625 : 1.0));
    }
  }
${last ? `
  // A small excess of heat fades at the given rate, a large one faster.
  // Only speeds relative to the gas around change, so no wave is slowed down.
  if (uCooling.x > 0.0) {
    vec4 around = texelFetch(uWarmth, ivec2(int(x.x * uCooling.z), 0), 0);
    if (around.w > 0.0) v += (v - around.xy) * 0.5 * uCooling.x * max(-20.0, 1.0 - around.z * uCooling.y);
  }
  clock.x = 0.0;
  x += v * uSlice;
  // Mirror images: for a wall moving at a constant speed the mirrored place is
  // exactly where the bounce ends.
  float radius = uWalls.x;
  vec2 end = texelFetch(uWorld, ivec2(0), 0).xy;
  end.x += end.y * uSlice;
  float left = uPiston.x + radius;
  float right = end.x - radius;
  bool solid = uWalls.w > 0.0;
  if (x.x < left) {
    x.x = 2.0 * left - x.x;
    if (v.x < uPiston.y) v.x = min(uWalls.y, 2.0 * uPiston.y - v.x);
    if (uPiston.z > 0.0) mark = vec2(-1.0, 1.0);
  } else if (solid && x.x > right) {
    x.x = 2.0 * right - x.x;
    if (v.x > end.y) v.x -= 2.0 * (v.x - end.y) * uWalls.z;
  }
  if (x.y < radius) {
    x.y = 2.0 * radius - x.y;
    v.y = abs(v.y);
  } else if (x.y > 1.0 - radius) {
    x.y = 2.0 * (1.0 - radius) - x.y;
    v.y = -abs(v.y);
  }
  x.y = clamp(x.y, radius, 1.0 - radius);
  x.x = max(left, solid ? min(right, x.x) : x.x);
  for (int n = 0; n < uBallCount; n++) {
    vec4 ball = uBalls[n];
    float reach = ball.z + radius;
    vec2 out_ = x - ball.xy;
    float far = length(out_) + 1e-9;
    if (far >= reach) continue;
    out_ /= far;
    float closing = uBallSpeeds[n].z + dot(uBallSpeeds[n].xy - v, out_);
    if (closing > 0.0) {
      v += 2.0 * closing * out_;
      v *= min(1.0, uWalls.y / length(v));
    }
    if (ball.w > 0.0) mark = vec2(-1.0, 1.0);
    x = ball.xy + out_ * min(2.0 * reach - far, reach + 2.0 * radius);
    x = clamp(x, vec2(left, radius), vec2(max(left, right), 1.0 - radius));
  }
  if (!solid && x.x > end.x && v.x > 0.0) {
    molecule = vec4(0.0);
    return;
  }
` : ""}
  // Reckoned back to the start of the slice a place may lie beyond a wall; its
  // sign must not change, or the molecule would be marked.
  molecule = vec4(${last ? "x" : "max(x, 1e-6)"} * mark, v);
}`;

// What far end and piston gave and took in this slice. One point per row of
// cells looks at those next to the two walls and recognises who has bounced:
// flown backwards, it would come from behind the wall.
const LOADS_VERTEX = `${HEAD}${COMMON}
uniform sampler2D uState, uCells, uWorld;
uniform float uSlice, uRadius;
uniform vec2 uPiston;  // place at the start of the slice, speed
uniform float uKick;   // what the far end takes, over the speed after a bounce; 0 if it is open
uniform int uReach;    // cells from the wall that a bounce may end in
flat out vec4 vLoad;
void main() {
  vec2 end = texelFetch(uWorld, ivec2(0), 0).xy;
  float left = uPiston.x + uRadius;
  float right = end.x - uRadius;
  ivec2 ends = ivec2(floor(vec2(right, left) * uGrid.x)) + ${BORDER};
  vLoad = vec4(0.0);
  for (int side = 0; side < 2; side++) {
    if (side == 0 && uKick == 0.0) continue;
    for (int i = -1; i < uReach; i++) {
      vec4 numbers = texelFetch(uCells, cellTexel(ivec2(side == 0 ? ends.x - i : ends.y + i, gl_VertexID + ${BORDER})), 0);
      for (int k = 0; k < 4; k++) {
        if (numbers[k] == 0.0) continue;
        vec4 m = texelFetch(uState, texelOf(int(numbers[k]) - 1), 0);
        float from = abs(m.x) - m.z * uSlice;
        if (side == 0 && from > right) vLoad.x += uKick * (end.y - m.z);
        if (side == 1 && from < left) vLoad.y += 2.0 * (m.z - uPiston.y);
      }
    }
  }
  gl_Position = vec4(0.0, 0.0, 0.0, 1.0);
  gl_PointSize = 1.0;
}`;

const LOADS = `${HEAD}
flat in vec4 vLoad;
out vec4 load;
void main() { load = vLoad; }`;

// The far end: place, speed, and both loads summed over the tick. A loose
// plate swings on its spring, preloaded against the pressure at rest.
const WORLD = `${HEAD}
uniform sampler2D uWorld, uLoad;
uniform float uSlice, uFirst;
uniform vec4 uPlate;  // rest place, preload per mass, stiffness per mass, 1 / mass
out vec4 world;
void main() {
  world = texelFetch(uWorld, ivec2(0), 0);
  vec2 load = texelFetch(uLoad, ivec2(0), 0).xy;
  if (uFirst > 0.0) world.zw = vec2(0.0);
  world.zw += load;
  if (uPlate.w == 0.0) return;
  world.x += world.y * uSlice;
  float offset = world.x - uPlate.x;
  world.y += load.x * uPlate.w - (uPlate.y + uPlate.z * offset) * uSlice;
  if (abs(offset) > ${PLATE_TRAVEL} && offset * world.y > 0.0) world.y *= -0.5;
}`;

// ---------------------------------------------------------------- measuring

// Sums over squares of cells: number, marks, fresh marks, speed squared; and
// velocity, collisions, late collisions.
const MAP = `${HEAD}${COMMON}
uniform sampler2D uState, uClock, uCells;
uniform int uSquare;
uniform vec4 uLevels;  // brightness of the four marks
layout(location = 0) out vec4 crowd;
layout(location = 1) out vec4 motion;
void main() {
  ivec2 base = ivec2(gl_FragCoord.xy) * uSquare + ${BORDER};
  crowd = motion = vec4(0.0);
  for (int j = 0; j < uSquare; j++) {
    if (base.y + j >= int(uGrid.y)) break;
    for (int i = 0; i < uSquare; i++) {
      vec4 numbers = texelFetch(uCells, cellTexel(base + ivec2(i, j)), 0);
      if (numbers == vec4(0.0)) continue;
      for (int k = 0; k < 4; k++) {
        if (numbers[k] == 0.0) continue;
        ivec2 t = texelOf(int(numbers[k]) - 1);
        vec4 m = texelFetch(uState, t, 0);
        if (m.x == 0.0) continue;
        int tag = int(m.x < 0.0) + 2 * int(m.y < 0.0);
        crowd += vec4(1.0, uLevels[tag], float(tag == 1), dot(m.zw, m.zw));
        float contacts = texelFetch(uClock, t, 0).y;
        motion += vec4(m.zw, floor(contacts), fract(contacts) * 16.0);
      }
    }
  }
}`;

const SUM = `${HEAD}
uniform sampler2D uCrowd, uMotion;
uniform ivec2 uBlock, uSize;
layout(location = 0) out vec4 crowd;
layout(location = 1) out vec4 motion;
void main() {
  ivec2 base = ivec2(gl_FragCoord.xy) * uBlock;
  crowd = motion = vec4(0.0);
  for (int j = base.y; j < min(base.y + uBlock.y, uSize.y); j++) {
    for (int i = base.x; i < min(base.x + uBlock.x, uSize.x); i++) {
      crowd += texelFetch(uCrowd, ivec2(i, j), 0);
      motion += texelFetch(uMotion, ivec2(i, j), 0);
    }
  }
}`;

// Temperature and flow along the tube, averaged over a stretch and some time so
// that a passing wave does not count as heat. GasTube does the same in stretches
// side by side; here each column has its own around it.
const WARMTH = `${HEAD}
uniform sampler2D uCrowd, uMotion, uBefore;
uniform int uReach;
uniform float uKeep;
uniform vec2 uCooling;  // strength in this tick, 1 / wanted temperature
uniform vec2 uSqueeze;  // where a column was before the piston moved: factor, offset
out vec4 warmth;  // flow, temperature, whether anything is known
void main() {
  int x = int(gl_FragCoord.x);
  int last = textureSize(uBefore, 0).x - 1;
  float from = clamp(gl_FragCoord.x * uSqueeze.x + uSqueeze.y - 0.5, 0.0, float(last));
  int left = int(from);
  warmth = mix(texelFetch(uBefore, ivec2(left, 0), 0), texelFetch(uBefore, ivec2(min(left + 1, last), 0), 0), fract(from));
  if (warmth.w > 0.0) warmth /= warmth.w;
  vec4 crowd = vec4(0.0);
  vec2 flow = vec2(0.0);
  for (int i = max(0, x - uReach); i <= min(last, x + uReach); i++) {
    crowd += texelFetch(uCrowd, ivec2(i, 0), 0);
    flow += texelFetch(uMotion, ivec2(i, 0), 0).xy;
  }
  if (crowd.x < 2.0) return;
  flow /= crowd.x;
  float heat = 0.5 * (crowd.w / crowd.x - dot(flow, flow));
  // What this tick has cooled away already is not remembered.
  float factor = 1.0 + 0.5 * uCooling.x * max(-20.0, 1.0 - warmth.z * uCooling.y);
  warmth = vec4(flow, mix(heat, warmth.z * factor * factor, uKeep * warmth.w), 1.0);
}`;

const REPORT = `${HEAD}
uniform sampler2D uColumns, uTotals, uTotalMotion, uWorld, uKnown, uStray;
uniform ivec2 uKnownTop, uStrayTop;
uniform int uColumnCount;
out vec4 value;
void main() {
  int x = int(gl_FragCoord.x);
  ivec2 o = ivec2(0);
  if (x < uColumnCount) value = texelFetch(uColumns, ivec2(x, 0), 0);
  else if (x == uColumnCount) value = vec4(dot(texelFetch(uKnown, uKnownTop, 0), vec4(1.0)), dot(texelFetch(uStray, uStrayTop, 0), vec4(1.0)), texelFetch(uTotals, o, 0).xw);
  else if (x == uColumnCount + 1) value = texelFetch(uTotalMotion, o, 0);
  else value = texelFetch(uWorld, o, 0);
}`;

// For tests: all equally fast.
const EQUAL = `${HEAD}${RANK}${RANDOM}
uniform sampler2D uState;
uniform float uSpeed;
out vec4 molecule;
void main() {
  ivec2 here = ivec2(gl_FragCoord.xy);
  float turn = 6.2831853 * random(rankOf(here), 11, 13).x;
  molecule = vec4(texelFetch(uState, here, 0).xy, uSpeed * vec2(cos(turn), sin(turn)));
}`;

const COPY = `${HEAD}
uniform sampler2D uState;
uniform int uRows;
out vec4 molecule;
void main() {
  ivec2 here = ivec2(gl_FragCoord.xy);
  molecule = here.y < uRows ? texelFetch(uState, here, 0) : vec4(0.0);
}`;

const PROGRAMS = {
  fill: { fragment: FILL },
  settle: { fragment: SETTLE },
  table: { fragment: TABLE, vertex: TABLE_VERTEX },
  count: { fragment: COUNT },
  stray: { fragment: STRAY },
  sort: { fragment: SORT },
  search3: { fragment: search(3), outputs: 3 },
  search4: { fragment: search(4), outputs: 3 },
  search5: { fragment: search(5), outputs: 3 },
  again: { fragment: AGAIN },
  exchange: { fragment: exchange(false), outputs: 2 },
  fly: { fragment: exchange(true), outputs: 2 },
  loads: { fragment: LOADS, vertex: LOADS_VERTEX },
  world: { fragment: WORLD },
  map: { fragment: MAP, outputs: 2 },
  sum: { fragment: SUM, outputs: 2 },
  warmth: { fragment: WARMTH },
  report: { fragment: REPORT },
  equal: { fragment: EQUAL },
  copy: { fragment: COPY },
};
for (const [name, source] of Object.entries(PROGRAMS)) if (!source.vertex) PROGRAMS[name] = wholePicture(source);

// The levels of a counting pyramid take turns between two textures, so that
// none is ever read while it is written.
class Pyramid {
  constructor(glx, width, height) {
    this.levels = [];
    const size = [[0, 0], [0, 0]];
    for (let w = width, h = height; w > 1 || h > 1;) {
      w = Math.ceil(w / 2);
      h = Math.ceil(h / 2);
      const k = this.levels.length;
      const side = size[k % 2];
      // The largest of each texture on the left, the others stacked beside it.
      const level = k < 2 ? { x: 0, y: 0 } : { x: this.levels[k % 2].width, y: k < 4 ? 0 : this.levels[k - 2].y + this.levels[k - 2].height };
      this.levels.push({ ...level, width: w, height: h });
      side[0] = Math.max(side[0], level.x + w);
      side[1] = Math.max(side[1], level.y + h);
    }
    this.targets = size.map(([w, h]) => glx.target(Math.max(1, w), Math.max(1, h), { format: "rgba32f", filter: "nearest" }));
    this.corners = new Float32Array(64);
    this.levels.forEach((level, k) => {
      level.fbo = this.targets[k % 2].fbo;
      level.texture = this.targets[k % 2].texture;
      this.corners.set([level.x, level.y], k * 4);
    });
    this.depth = this.levels.length - 1;
    const top = this.levels[this.depth];
    this.top = [top.x, top.y];
    this.total = top.texture;
  }
}

// ---------------------------------------------------------------- the tube

const drawsLines = new WeakMap(); // GLX -> see GasTubeGpu.drawsLines

function needBlending({ gl }) {
  if (!gl.getExtension("EXT_color_buffer_float") || !gl.getExtension("EXT_float_blend")) {
    throw new Error("This GPU cannot blend 32-bit numbers, which a large gas needs.");
  }
}

export class GasTubeGpu {
  constructor(glx, options = {}) {
    needBlending(glx);
    this.glx = glx;
    this.length = options.length ?? 3.9;
    this.size = options.size ?? 1; // of the discs, over that of gas-core.js
    this.thermal = options.thermal ?? 0.393;
    this.seed = (options.seed ?? 1) & 0xffffff;
    this.random = createRandom(this.seed); // for the scene, the gas has its own
    // Collisions a molecule may average per slice. Unlike on the CPU several
    // in one slice are computed exactly, one after the other; but the more of
    // them, the more are found too late.
    this.tolerance = options.tolerance ?? 0.3;
    this.cooling = options.cooling ?? 0;
    // A hot gas needs more slices. Up to this many times those at rest it gets
    // them, then precision gives way to speed. Infinity: never.
    this.patience = options.patience ?? 2;
    this.colliding = true;
    const { from } = options;
    this.pistonX = options.pistonX ?? 0.2;
    this.restX = options.restX ?? this.pistonX; // the density at rest refers to this position
    this.pistonSpeed = 0;
    this.end = from?.end ?? "wall";
    this.balls = [];

    this.tick = 0;
    this.time = 0;
    this.influx = 0;
    this.left = 0; // slices of the tick in progress
    this.fading = [0, 0]; // how bright the two groups of retired marks still are
    this.tags = [0, 1, 2, 3];
    this.turnover = 0;
    this.outside = [0, 1]; // molecules to be put outside an end just opened, and rows of them
    this.cull = Infinity;
    this.space = {};
    this.waiting = []; // reports on their way
    this.arrived = [];
    this.known = []; // what steers the gas, by tick
    this.spare = [];
    this.collisions = 0;
    this.collisionRate = 0;
    this.endLoad = 0;
    this.temperature = this.thermal ** 2;
    this.hottest = this.temperature; // of all stretches of the tube
    try {
      this.lines = GasTubeGpu.drawsLines(glx);
      this.start(options.molecules ?? 100000, from);
    } catch (error) {
      this.dispose();
      throw error;
    }
  }

  start(molecules, from) {
    const { glx } = this;
    this.forgetErrors();
    this.log = glx.target(mostColumns(this.length) + EXTRA, LOG, { format: "rgba32f", filter: "nearest" });
    this.load = glx.target(1, 1, { format: "rgba32f", filter: "nearest" });
    this.totals = glx.target(1, 1, { format: "rgba32f", filter: "nearest", attachments: 2 });
    this.world = glx.double(1, 1, { format: "rgba32f", filter: "nearest" });
    this.setTarget(from ? from.target : molecules);
    this.arriving = this.leaving = false;
    this.placeEnd(from?.endX, from?.endSpeed);
    this.count = this.present = from ? from.count : this.target;
    if (from) {
      this.takeOver(from);
      if (this.end === "open" ? !from.settled : from.count !== this.target) this.expect();
    } else {
      this.pass("fill", {
        uSeed: this.seed, uThermal: this.thermal, uDiameter: this.diameter,
        uRoom: this.roomFrom(this.pistonX, this.length), uPlaces: [this.target, this.rowsOf(this.target, this.length - this.pistonX)],
      }, this.read.plain);
    }
    this.energy = this.count * this.temperature;
    this.rebuildOrder();
  }

  // Marks that were fading all go on from the same brightness.
  takeOver({ x, y, vx, vy, tag, count, temperature, collisionRate }) {
    const { gl } = this.glx;
    const { rows } = this.space;
    const state = new Float32Array(WIDTH * rows * 4);
    for (let p = 0; p < count; p += 1) {
      const fading = tag[p] > 0 && tag[p] < 1;
      if (fading) this.fading[0] = Math.max(this.fading[0], tag[p]);
      state.set([tag[p] === 1 ? -x[p] : x[p], fading ? -y[p] : y[p], vx[p], vy[p]], p * 4);
    }
    gl.bindTexture(gl.TEXTURE_2D, this.read.state);
    gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, WIDTH, rows, gl.RGBA, gl.FLOAT, state);
    this.temperature = this.hottest = temperature;
    this.collisionRate = collisionRate;
  }

  // Where centres can be between two places along the tube ...
  roomFrom(from, to) {
    const r = this.diameter / 2;
    return [from + r, r, Math.max(0, to - from - 2 * r), 1 - 2 * r];
  }

  // ... and how many rows spread `count` of them evenly there.
  rowsOf(count, length) {
    return Math.max(1, Math.round(Math.sqrt(count / length)));
  }

  // Whether the ends of lines land where they should, which writeTable() relies
  // on. Tried out once on every GPU, with a small gas.
  static drawsLines(glx) {
    if (!drawsLines.has(glx)) {
      drawsLines.set(glx, true);
      const tube = new GasTubeGpu(glx, { molecules: 2000 });
      drawsLines.set(glx, tube.strays() < 100);
      tube.dispose();
    }
    return drawsLines.get(glx);
  }

  // The space a gas needs, checked against the limits of this GPU.
  // Through an open end there may come more than wanted.
  static plan(glx, { molecules, length = 3.9, pistonX = 0.2, size = 1, open = false }) {
    const limit = glx.gl.getParameter(glx.gl.MAX_TEXTURE_SIZE);
    const capacity = open ? Math.ceil(molecules * 1.18) + 2000 : molecules;
    const density = molecules / (length - pistonX);
    const diameter = discDiameter(density, size);
    const cell = 2 * (packing(density, diameter) > CROWDED ? SMALL_QUARTER : QUARTER) * diameter;
    const inner = Math.ceil((length + PLATE_TRAVEL) / cell) + 1;
    const columns = inner + 2 * BORDER;
    const rowsPerFold = Math.ceil(1 / cell) + 1 + 2 * BORDER;
    const tableWidth = Math.min(columns, 1 << FOLD_BITS);
    const tableHeight = rowsPerFold * Math.ceil(columns / tableWidth);
    const rows = Math.ceil(capacity / WIDTH / BLOCK) * BLOCK;
    let wide = 1; // cells per column of the report
    while (inner / wide > mostColumns(length)) wide *= 2;
    const square = Math.min(4, wide);
    const cells = tableWidth * tableHeight;
    const mapWidth = Math.ceil(inner / square);
    return {
      diameter, density, cell, rowsPerFold, tableWidth, tableHeight, rows, square, wide, mapWidth,
      mapHeight: Math.ceil((rowsPerFold - 2 * BORDER) / square),
      columns: Math.ceil(inner / wide),
      // Table with its sums; states, choices and lists; and what drivers add.
      bytes: 1.4 * (cells * 25 + rows * WIDTH * 86),
      fits: capacity <= MAX_MOLECULES && Math.max(rows, tableHeight, tableWidth, mapWidth) <= limit && cells * 16 <= MAX_BYTES,
    };
  }

  // Compiles all programs without holding up the page. Optional, but without
  // it the first ticks of the first tube stop the page for half a second.
  static async prepare(glx) {
    needBlending(glx);
    await compile(glx, [...Object.values(PROGRAMS), ...VIEW_PROGRAMS]);
    GasTubeGpu.drawsLines(glx);
  }

  // The most molecules the texture limits allow. How much memory there is no page
  // can find out; who has an idea passes it as `bytes`.
  static limit(glx, { bytes = Infinity, ...options } = {}) {
    let low = 1000;
    let high = MAX_MOLECULES;
    while (high - low > 1000) {
      const middle = Math.floor((low + high) / 2);
      const plan = GasTubeGpu.plan(glx, { ...options, molecules: middle });
      if (plan.fits && plan.bytes <= bytes) low = middle;
      else high = middle;
    }
    return low;
  }

  // ------------------------------------------------------------- population

  // All that are too many leave at once, because the discs grow at once; new
  // ones join over the next ticks.
  setTarget(count) {
    const target = Math.max(1, Math.round(count));
    if (target === this.target) return;
    this.reserve(target);
    this.expect();
    this.leaving = true;
  }

  // The discs grow or shrink at once. Those that overlap then part like any
  // others that touch, so the gas gains no energy from it. Where two crowd into
  // one place of the table only one is seen, until they have parted.
  setSize(size) {
    if (size !== this.size) this.change("size", size);
  }

  // Less than `size` where discs that wide would fill the tube.
  get sizeInUse() {
    return this.diameter / discDiameter(this.density);
  }

  // False from a new target until the gas has reached it.
  get settled() {
    return !this.arriving;
  }

  // How many there should be. Behind an open end, with those outside it, as many
  // as the piston leaves room for.
  get expected() {
    return this.expectedAt(this.pistonX);
  }

  expectedAt(pistonX) {
    return this.end === "open" ? Math.round(this.density * (this.endX - pistonX)) : this.target;
  }

  get filled() {
    return this.present / this.expected;
  }

  // From now on the number of molecules is brought to the wanted one exactly.
  expect() {
    this.arriving = true;
    this.arrivingSince = this.tick;
  }

  // Sets something the textures depend on, or leaves it if there is no room.
  change(name, value) {
    const before = this[name];
    this[name] = value;
    try {
      this.reserve();
    } catch (error) {
      this[name] = before;
      throw error;
    }
  }

  // Makes room for `target` molecules. `tidy` also gives back what they no longer
  // need: only when nobody else is left. If the GPU cannot, everything stays as
  // it was.
  reserve(target = this.target, tidy = false) {
    const { glx, space } = this;
    const options = { length: this.length, pistonX: this.restX, size: this.size, open: this.end === "open" };
    const plan = GasTubeGpu.plan(glx, { ...options, molecules: target });
    const wanted = `${target.toLocaleString("en-US")} molecules`;
    if (!plan.fits) {
      const most = GasTubeGpu.limit(glx, options);
      throw new Error(`${wanted} of this size do not fit into this GPU's textures, about ${most.toLocaleString("en-US")} would.`);
    }
    if (plan.rows < space.rows && !(tidy && plan.rows * 3 < space.rows)) plan.rows = space.rows;
    const settled = Boolean(this.read);
    let changed;
    try {
      changed = this.build(plan);
    } catch (cause) {
      if (settled) {
        this.space = {};
        this.build(space);
        this.rebuildOrder();
      }
      this.forgetErrors();
      throw new Error(`The GPU has no room for ${wanted} (about ${(plan.bytes / 2 ** 30).toFixed(1)} GB).`, { cause });
    }
    Object.assign(this, { target, diameter: plan.diameter, density: plan.density });
    if (changed && settled) this.rebuildOrder();
  }

  rebuildOrder() {
    this.writeTable();
    this.findStrays();
    this.countAll();
    this.reorder();
  }

  // Creates the textures `space` asks for in place of those of another size.
  // The molecules move over last.
  build(space) {
    const { glx } = this;
    const { gl } = glx;
    const { rows, tableWidth, tableHeight } = space;
    const moved = rows !== this.space.rows;
    const redone = ["tableWidth", "tableHeight", "mapWidth", "columns"].some((key) => space[key] !== this.space[key]);
    const near = { filter: "nearest" };
    if (this.read) this.forgetErrors(); // only what follows counts; a new tube has begun to in start()
    if (moved) {
      this.freeLists();
      this.write = this.makeState(rows);
      this.choice = glx.target(WIDTH, rows, { format: "rg32f", ...near });
      this.near = glx.target(WIDTH, rows, { format: "rgba32f", ...near });
      this.more = glx.target(WIDTH, rows, { format: "rgba32f", ...near });
      this.found = this.over([this.choice.texture, this.near.texture, this.more.texture], WIDTH, rows);
      this.stray = new Pyramid(glx, WIDTH, rows);
    }
    if (redone) {
      this.freeTable();
      this.cells = glx.target(tableWidth, tableHeight, { format: "rgba32f", ...near });
      this.crowd = new Pyramid(glx, tableWidth, tableHeight);
      const sums = { format: "rgba32f", ...near, attachments: 2 };
      this.map = glx.target(space.mapWidth, space.mapHeight, sums);
      this.strips = glx.target(space.columns, Math.ceil(space.mapHeight / STRIPS), sums);
      this.columns = glx.target(space.columns, 1, sums);
      this.warmth = glx.double(space.columns, 1, { format: "rgba32f", ...near });
    }
    const check = () => {
      if (gl.getError() !== gl.NO_ERROR) throw new Error("Out of memory.");
    };
    if (moved) {
      if (this.read) check(); // or the molecules would move into nothing
      if (this.read) this.pass("copy", { uState: this.read.state, uRows: Math.min(rows, this.read.plain.height) }, this.write.plain);
      this.freeState(this.read);
      this.read = this.write;
      this.write = null;
      this.write = this.makeState(rows);
    }
    check();
    this.space = space;
    this.grid = [1 / space.cell, space.rowsPerFold];
    return moved || redone;
  }

  forgetErrors() {
    const { gl } = this.glx;
    while (gl.getError() !== gl.NO_ERROR);
  }

  freeLists() {
    this.freeState(this.write);
    this.glx.gl.deleteFramebuffer(this.found?.fbo ?? null);
    this.glx.dispose(this.choice, this.near, this.more, ...(this.stray?.targets || []));
    this.write = this.found = this.choice = this.near = this.more = this.stray = null;
  }

  freeTable() {
    this.glx.dispose(this.cells, this.map, this.strips, this.columns, this.warmth, ...(this.crowd?.targets || []));
    this.cells = this.map = this.strips = this.columns = this.warmth = this.crowd = null;
  }

  makeState(rows) {
    const { glx } = this;
    const state = glx.texture(WIDTH, rows, { format: "rgba32f", filter: "nearest" });
    const clock = glx.texture(WIDTH, rows, { format: "rg16f", filter: "nearest" });
    return { state, clock, plain: this.over([state], WIDTH, rows), full: this.over([state, clock], WIDTH, rows) };
  }

  freeState(molecules) {
    if (!molecules) return;
    const { gl } = this.glx;
    this.glx.dispose(molecules.state, molecules.clock);
    gl.deleteFramebuffer(molecules.plain.fbo);
    gl.deleteFramebuffer(molecules.full.fbo);
  }

  // A framebuffer over textures that exist already.
  over(textures, width, height) {
    const { gl } = this.glx;
    const fbo = gl.createFramebuffer();
    gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
    textures.forEach((texture, k) => gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0 + k, gl.TEXTURE_2D, texture, 0));
    gl.drawBuffers(textures.map((_, k) => gl.COLOR_ATTACHMENT0 + k));
    if (gl.checkFramebufferStatus(gl.FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE) throw new Error("A framebuffer could not be made.");
    return { fbo, width, height };
  }

  // "wall", "open" (still gas outside) or "plate" (loose, on a spring).
  setEnd(kind) {
    if (kind === this.end) return;
    this.change("end", kind);
    this.placeEnd();
    this.cull = this.endX - this.diameter / 2;
    const outside = kind === "open" ? Math.round(this.density * OPEN_MARGIN) : 0;
    this.outside = [outside, this.rowsOf(outside, OPEN_MARGIN)];
    if (kind !== "open") this.expect();
  }

  placeEnd(endX = this.length + (this.end === "open" ? OPEN_MARGIN : 0), endSpeed = 0) {
    this.endX = endX;
    this.endSpeed = endSpeed;
    this.endSince = this.tick;
    const { gl } = this.glx;
    gl.bindTexture(gl.TEXTURE_2D, this.world.read.texture);
    gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, 1, 1, gl.RGBA, gl.FLOAT, new Float32Array([endX, endSpeed, 0, 0]));
  }

  // The marks of the latest push start to fade.
  retireMarks() {
    // Marks still fading keep their own pace; the group nearer its end makes room.
    const group = this.fading[0] <= this.fading[1] ? 0 : 1;
    this.tags = this.tags.map((tag) => (tag === 2 + group ? 0 : tag === 1 ? 2 + group : tag));
    this.fading[group] = 1;
  }

  ageMarks(dt, turnover = 0) {
    this.turnover = turnover * dt;
    this.fading.forEach((level, group) => {
      if (level <= 0) return;
      this.fading[group] = Math.max(0, level - dt / MARK_FADE);
      if (this.fading[group] === 0) this.tags = this.tags.map((tag) => (tag === 2 + group ? 0 : tag));
    });
  }

  // Molecules join or leave over a few ticks, as in GasTube. Through
  // an open end as many come in as a gas at rest outside would send; there the
  // number is only corrected when it is far off.
  settle(dt) {
    const open = this.end === "open";
    let entering = 0;
    if (open) {
      this.influx += ((this.density * this.thermal) / Math.sqrt(2 * Math.PI)) * this.stiffness * dt;
      entering = Math.floor(this.influx);
      this.influx -= entering;
    }
    // Without collisions nothing would spread the heat of the piston from one
    // direction to the other; there molecules start afresh now and then instead.
    const renewed = this.colliding ? 0 : this.cooling * dt;
    const retagged = this.tags.some((tag, n) => tag !== n);
    if (!this.arriving && !open && !retagged && !this.turnover && !renewed && this.cull === Infinity) return;
    const slack = this.arriving || !open ? 0 : Math.round(this.target * STRAYED);
    this.foresee(slack);
    this.pass("settle", {
      uState: this.read.state, uWorld: this.world, uKnown: this.crowd.total, uStray: this.stray.total, uKnownTop: this.crowd.top, uStrayTop: this.stray.top,
      uSeed: (this.seed * 7919 + this.tick) & 0xffffff,
      uTarget: this.expected, uSlack: slack, uAtOnce: this.leaving ? 1 : 0, uEntering: entering,
      uInside: [this.pistonX, this.diameter / 2], uEntry: [this.endX, this.thermal, dt, Math.min(this.cull, 1e9)],
      uTags: this.tags, uTurnover: this.turnover, uRenew: renewed,
      uRoom: this.roomFrom(this.length, this.endX), uPlaces: this.outside,
    }, this.write.plain);
    // The counts in the clocks start again with the tick, so they can stay.
    this.swap();
    this.tags = [0, 1, 2, 3];
    this.outside = [0, 1];
    this.cull = Infinity;
    this.leaving = false;
  }

  // How many there will be after SETTLE. The reports tell it some ticks later,
  // too late for the brightness of a gas that grows tenfold in half a second.
  foresee(slack) {
    const missing = this.expected - this.outside[0] - this.present;
    const some = Math.max(6, Math.floor(this.present / 10));
    this.present += this.outside[0];
    if (missing > slack) this.present += Math.min(missing, some);
    else if (missing < 0 && slack === 0) this.present += this.leaving ? missing : Math.max(missing, -some);
  }

  // --------------------------------------------------------------- stepping

  setColliding(colliding) {
    this.colliding = colliding;
    if (!colliding) this.collisionRate = 0;
  }

  // The piston moves at `pistonSpeed` and the balls at their own speeds
  // throughout the step.
  step(dt) {
    this.begin(dt);
    this.advance(Infinity);
  }

  // Starts a tick and returns the number of slices it takes.
  begin(dt) {
    if (this.left > 0) this.advance(Infinity);
    this.collect(this.tick + 1 - LAG);
    this.recall();
    this.tick += 1;
    this.time += dt;
    this.settle(dt);
    const slices = this.slicesFor(dt);
    const h = dt / slices;
    const speed = Math.sqrt(Math.max(this.temperature, 1e-6));
    const kicked = Math.min(MAX_SPEED, kickSpeed(this));
    // Over how far a search of 3 x 3 cells reaches for sure, beyond a disc's own width.
    const travel = (Math.max(speed, kicked / 3) * h) / (this.space.cell - this.diameter);
    this.part = {
      dt, h, slices, span: travel < 0.56 ? 3 : travel < 0.88 ? 4 : 5,
      reach: Math.min(40, Math.max(6, Math.ceil((Math.max(4 * speed, kicked) * h) / this.space.cell) + 2)),
    };
    this.left = slices;
    return slices;
  }

  // How often the search for partners is repeated within a tick.
  slicesFor(dt) {
    const least = Math.max(2, Math.ceil((kickSpeed(this) * dt) / MAX_FLIGHT));
    if (!this.colliding) return least;
    const speed = Math.sqrt(Math.max(this.temperature, 1e-6));
    const crowding = (this.length - this.restX) / Math.max(0.1, this.length - this.pistonX);
    // With time to spare the hottest stretch sets the pace, else the mean.
    const heat = this.patience === Infinity ? this.hottest : this.temperature;
    const wanted = this.cut(Math.sqrt(Math.max(heat, 1e-6)) * dt, crowding);
    // Even with little patience no molecule may fly past the cells it searches,
    // nor the piston overrun too many at once.
    const enough = Math.max(this.patience * this.cut(this.thermal * dt, 1), (speed * dt) / (FLIGHT * this.diameter));
    const overrun = (Math.abs(this.pistonSpeed) * dt) / (3 * this.diameter);
    return Math.max(least, Math.ceil(Math.min(wanted, enough)), Math.ceil(overrun));
  }

  // How many slices a tick needs in which molecules fly `far`, in a gas
  // `crowding` times as dense as at rest. Beyond close packing there is no path.
  cut(far, crowding) {
    const density = this.density * Math.min(crowding, 0.8 / this.packing);
    const path = meanFreePath(density, this.diameter);
    return far / Math.min((this.tolerance * path) / Math.sqrt(Math.PI / 2), FLIGHT * this.diameter);
  }

  // Works on up to `count` slices of the tick; returns how many are left.
  advance(count) {
    for (let n = Math.min(count, this.left); n > 0; n -= 1) {
      const parts = this.slice();
      while (!parts.next().done);
    }
    return this.left;
  }

  // False while the GPU is several ticks behind. A live scene then leaves out
  // its tick, so that time passes more slowly; step() would wait for the GPU
  // and hold up the page.
  get ready() {
    this.collect();
    if (this.waiting.length < LEAD) return true;
    this.glx.gl.flush(); // or Chrome would not look at the fences again
    return false;
  }

  // One tick that never keeps the GPU for much longer than `budget` ms.
  async stepGently(dt, budget = 60) {
    this.begin(dt);
    this.pace ||= 1;
    while (this.left > 0) {
      const count = Math.min(this.left, Math.max(1, Math.floor(this.pace)));
      const started = performance.now();
      if (this.pace >= 1) this.advance(count);
      else for (const parts = this.slice(); !parts.next().done;) await this.idle();
      await this.idle();
      const spent = Math.max(0.5, performance.now() - started);
      this.pace = Math.min(this.pace * 2, (count * budget) / spent);
    }
    this.collect(this.tick);
  }

  // Slices of the latest tick.
  get substeps() {
    return this.part ? this.part.slices : 2;
  }

  // Resolves when the GPU has done everything asked of it so far.
  idle() {
    return idle(this.glx.gl);
  }

  // One slice, in parts so that a slow GPU can be given a rest between them.
  * slice() {
    const { part, diameter } = this;
    const { h, span } = part;
    const first = this.left === part.slices;
    const last = this.left === 1;
    this.writeTable();
    yield;
    if (last) this.findStrays();
    this.pistonX += this.pistonSpeed * h;
    const solid = this.end === "open" ? 0 : 1;
    const mass = this.end === "plate" ? Math.max(4, PLATE_MASS * this.target) : Infinity;
    const piston = [this.pistonX, this.pistonSpeed, this.pistonSpeed > 0.12 * this.thermal ? 1 : 0, 0];
    const walls = [diameter / 2, MAX_SPEED, mass === Infinity ? 1 : mass / (1 + mass), solid];
    const count = this.colliding ? ROUNDS : 1;
    if (!this.colliding) this.clear(this.choice);
    for (let round = 0; round < count; round += 1) {
      const values = {
        uState: this.read.state, uClock: this.read.clock, uCells: this.cells, uNear: this.near, uMore: this.more, uChoice: this.choice,
        uGrid: this.grid, uDiameter: diameter, uSlice: h, uFirst: first && round === 0 ? 1 : 0,
      };
      if (this.colliding && round === 0) this.pass(`search${span}`, values, this.found);
      else if (this.colliding) this.pass("again", values, this.choice);
      if (round < count - 1) this.pass("exchange", values, this.write.full);
      else {
        this.pass("fly", {
          ...values, uWorld: this.world, uWarmth: this.warmth, uPiston: piston, uWalls: walls,
          uCooling: [first && this.colliding ? this.cooling * part.dt : 0, 1 / this.thermal ** 2, 1 / (this.space.cell * this.space.wide)], ...this.moveBalls(h),
        }, this.write.full);
      }
      this.swap();
      yield;
    }
    this.weigh(first, h, mass);
    this.left -= 1;
    if (!last) return;
    this.measure();
    yield;
    this.countAll();
    yield;
    this.reorder();
    this.report();
  }

  moveBalls(h) {
    const balls = this.balls.slice(0, MAX_BALLS);
    const places = new Float32Array(MAX_BALLS * 4);
    const speeds = new Float32Array(MAX_BALLS * 4);
    balls.forEach((ball, n) => {
      ball.x += ball.vx * h;
      ball.y += ball.vy * h;
      ball.radius += ball.growth * h;
      const marks = Math.max(ball.growth, Math.hypot(ball.vx, ball.vy)) > 0.12 * this.thermal;
      places.set([ball.x, ball.y, ball.radius, marks ? 1 : 0], n * 4);
      speeds.set([ball.vx, ball.vy, ball.growth, 0], n * 4);
    });
    return { uBallCount: balls.length, uBalls: places, uBallSpeeds: speeds };
  }

  // Loads on piston and far end, and the motion of a loose plate.
  weigh(first, h, mass) {
    const { gl } = this.glx;
    const share = mass === Infinity ? 1 : mass / (1 + mass);
    this.clear(this.load);
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.ONE, gl.ONE);
    this.use("loads", {
      uState: this.read.state, uCells: this.cells, uWorld: this.world, uGrid: this.grid, uSlice: h, uRadius: this.diameter / 2,
      uPiston: [this.pistonX - this.pistonSpeed * h, this.pistonSpeed], uKick: this.end === "open" ? 0 : (2 * share) / (2 * share - 1),
      uReach: this.part.reach,
    });
    gl.drawArrays(gl.POINTS, 0, this.space.rowsPerFold - 2 * BORDER);
    gl.blendFunc(gl.ONE, gl.ZERO);
    gl.disable(gl.BLEND);
    const preload = this.density * this.thermal ** 2 * this.stiffness;
    this.pass("world", {
      uWorld: this.world, uLoad: this.load, uSlice: h, uFirst: first ? 1 : 0,
      uPlate: mass === Infinity ? [0, 0, 0, 0] : [this.length, preload / mass, PLATE_RATE ** 2, 1 / mass],
    }, this.world.write);
    this.world.swap();
  }

  writeTable() {
    const { gl } = this.glx;
    const { cells } = this;
    this.clear(cells);
    gl.enable(gl.BLEND);
    gl.blendEquation(gl.MAX);
    this.use("table", { uState: this.read.state, uGrid: this.grid, uTable: [cells.width, cells.height], uPoints: this.lines ? 0 : 1 });
    const count = WIDTH * this.space.rows;
    gl.drawArrays(this.lines ? gl.LINES : gl.POINTS, 0, count);
    gl.blendEquation(gl.FUNC_ADD);
    gl.disable(gl.BLEND);
  }

  // Counts those in the table and those who found no place in it.
  countAll() {
    const { cells, crowd, stray } = this;
    let below = cells;
    for (const level of crowd.levels) {
      this.countUp(below, level, below === cells);
      below = level;
    }
    for (let k = 1; k < stray.levels.length; k += 1) this.countUp(stray.levels[k - 1], stray.levels[k], false);
  }

  // Stores the molecules by place. The table may be one slice old, that makes
  // the order only a little less perfect.
  reorder() {
    const { cells, crowd, stray } = this;
    this.pass("sort", {
      uState: this.read.state, uCells: cells,
      uKnownEven: crowd.targets[0], uKnownOdd: crowd.targets[1], uStrayEven: stray.targets[0], uStrayOdd: stray.targets[1],
      uKnownLevels: crowd.corners, uStrayLevels: stray.corners, uKnownDepth: crowd.depth, uStrayDepth: stray.depth,
    }, this.write.plain);
    this.swap();
  }

  findStrays() {
    this.pass("stray", { uState: this.read.state, uCells: this.cells, uGrid: this.grid }, this.stray.levels[0]);
  }

  countUp(from, to, numbers) {
    this.pass("count", {
      uSource: from, uFrom: [from.x || 0, from.y || 0, from.width, from.height], uTo: [to.x, to.y, 0, 0], uNumbers: numbers ? 1 : 0,
    }, to);
  }

  swap() {
    [this.read, this.write] = [this.write, this.read];
  }

  // --------------------------------------------------------------- measures

  get levels() {
    return [0, 1, this.fading[0], this.fading[1]];
  }

  // Sums over small squares, then over ever longer pieces of the tube: many
  // short additions, because the GPU does those side by side.
  measure() {
    const { space, map, strips, columns, totals } = this;
    this.pass("map", {
      uState: this.read.state, uClock: this.read.clock, uCells: this.cells, uGrid: this.grid, uSquare: space.square, uLevels: this.levels,
    }, map);
    const add = (from, block, to) => this.pass("sum", {
      uCrowd: from.textures[0], uMotion: from.textures[1], uBlock: block, uSize: [from.width, from.height],
    }, to);
    add(map, [space.wide / space.square, STRIPS], strips);
    add(strips, [1, strips.height], columns);
    add(columns, [columns.width, 1], totals);
    if (this.cooling > 0) {
      const { dt } = this.part;
      const width = space.cell * space.wide;
      // The piston squeezes the gas and with it what is remembered of its heat.
      const before = this.pistonX - this.pistonSpeed * dt;
      const squeeze = (this.length - before) / Math.max(0.1, this.length - this.pistonX);
      this.pass("warmth", {
        uCrowd: columns.textures[0], uMotion: columns.textures[1], uBefore: this.warmth,
        uReach: Math.round(SLICE_LENGTH / 2 / width), uKeep: Math.exp(-dt / SLICE_MEMORY),
        uSqueeze: [squeeze, (before - this.pistonX * squeeze) / width],
        uCooling: [this.colliding ? this.cooling * dt : 0, 1 / this.thermal ** 2],
      }, this.warmth.write);
      this.warmth.swap();
    }
  }

  // Writes the tick into the log and asks for it without waiting.
  report() {
    const { gl } = this.glx;
    const { crowd, stray } = this;
    const { columns } = this.space;
    const width = columns + EXTRA;
    const row = this.tick % LOG;
    this.pass("report", {
      uColumns: this.columns.textures[0], uTotals: this.totals.textures[0], uTotalMotion: this.totals.textures[1], uWorld: this.world,
      uKnown: crowd.total, uStray: stray.total, uKnownTop: crowd.top, uStrayTop: stray.top, uColumnCount: columns,
    }, { fbo: this.log.fbo, x: 0, y: row, width, height: 1 });
    const buffer = this.spare.pop() || gl.createBuffer();
    gl.bindBuffer(gl.PIXEL_PACK_BUFFER, buffer);
    if (!buffer.size) {
      buffer.size = this.log.width * 16;
      gl.bufferData(gl.PIXEL_PACK_BUFFER, buffer.size, gl.STREAM_READ);
    }
    gl.readPixels(0, row, width, 1, gl.RGBA, gl.FLOAT, 0);
    gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null);
    this.waiting.push({
      buffer, sync: gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0), row, columns,
      tick: this.tick, time: this.time, dt: this.part.dt, slices: this.part.slices, pistonX: this.pistonX, pistonSpeed: this.pistonSpeed,
      binWidth: this.space.cell * this.space.wide, density: this.density, diameter: this.diameter,
    });
    gl.flush();
  }

  // Takes in what has arrived, and waits for everything up to tick `due`.
  collect(due = -Infinity) {
    const { gl } = this.glx;
    while (this.waiting.length > 0) {
      const next = this.waiting[0];
      const here = gl.getSyncParameter(next.sync, gl.SYNC_STATUS) === gl.SIGNALED;
      if (!here && next.tick > due) return;
      const width = next.columns + EXTRA;
      const data = new Float32Array(width * 4);
      if (here) {
        gl.bindBuffer(gl.PIXEL_PACK_BUFFER, next.buffer);
        gl.getBufferSubData(gl.PIXEL_PACK_BUFFER, 0, data);
        gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null);
      } else {
        gl.bindFramebuffer(gl.FRAMEBUFFER, this.log.fbo);
        gl.readPixels(0, next.row, width, 1, gl.RGBA, gl.FLOAT, data);
      }
      gl.deleteSync(next.sync);
      this.spare.push(next.buffer);
      this.waiting.shift();
      this.receive(next, data);
    }
  }

  receive({ buffer, sync, row, columns, ...about }, data) {
    const at = columns * 4;
    const [listed, strays, seen, square, momentumX, momentumY, contacts, late, endX, endSpeed, endLoad, pistonLoad] = data.subarray(at, at + 12);
    const count = listed + strays;
    // Strays are missing in the sums; they are like the others.
    const all = seen > 0 ? count / seen : 0;
    const sums = data.subarray(0, at);
    for (let n = 0; n < at; n += 1) sums[n] *= all;
    const temperature = seen > 0 ? square / seen / 2 : this.thermal ** 2;
    const report = {
      ...about, count, strays, temperature, momentum: [momentumX, momentumY], endX, endSpeed, endLoad, pistonLoad,
      collisions: (contacts / 2) * all, late: contacts > 0 ? late / contacts : 0,
      columns: sums, // number, marks, fresh marks, speed squared
    };
    this.latest = report;
    this.count = count;
    if (!this.arriving) this.present = count;
    this.collisions += report.collisions;
    this.endLoad += endLoad;
    if (this.colliding) this.collisionRate += (report.collisions / about.dt - this.collisionRate) * Math.min(1, about.dt / 0.4);
    this.known.push({ tick: about.tick, count, pistonX: about.pistonX, temperature, hottest: this.hottestIn(report) });
    this.arrived.push(report);
    if (this.arrived.length > 600) this.arrived.shift();
  }

  // Temperature of the hottest stretch of the tube, its flow included. Near a
  // piston that shoves it is far above the mean, above all in a long tube.
  hottestIn({ columns, binWidth, temperature }) {
    const stretch = Math.max(1, Math.round(SLICE_LENGTH / binWidth));
    let hottest = temperature;
    for (let from = 0; from < columns.length / 4; from += stretch) {
      let number = 0;
      let square = 0;
      for (let n = from; n < Math.min(from + stretch, columns.length / 4); n += 1) {
        number += columns[n * 4];
        square += columns[n * 4 + 3];
      }
      if (number > 60) hottest = Math.max(hottest, square / number / 2);
    }
    return hottest;
  }

  // Everything that steers the gas is as old as LAG ticks, always, even if
  // newer numbers are here already: that keeps a run repeatable.
  recall() {
    const { known } = this;
    const due = this.tick + 1 - LAG;
    while (known.length > 1 && known[1].tick <= due) known.shift();
    const base = known[0];
    if (base?.tick <= due) {
      this.temperature = base.temperature;
      this.hottest = base.hottest;
      const open = this.end === "open";
      const missing = this.expectedAt(base.pistonX) - base.count;
      if (open && !this.arriving && missing > this.target * STRAYED) this.expect();
      if (this.arriving && base.tick > this.arrivingSince && Math.abs(missing) <= (open ? this.target * 0.02 : 0)) {
        this.arriving = false;
        this.reserve(this.target, true);
      }
    }
    this.energy = this.count * this.temperature;
    // The plate is drawn where it is now, not where it was.
    if (this.latest && this.end === "plate" && this.latest.tick > this.endSince) {
      const age = (this.tick - this.latest.tick) * this.latest.dt;
      this.endX = this.latest.endX + this.latest.endSpeed * age;
      this.endSpeed = this.latest.endSpeed;
    }
  }

  // All reports that came in since the last call, oldest first.
  takeReports() {
    this.collect();
    return this.arrived.splice(0);
  }

  // Waits for every report; for tests.
  settleReports() {
    this.collect(this.tick);
    return this.latest;
  }

  // Counts per slice of the tube as in GasTube, from the latest report. The
  // columns of the report are spread over the bins they overlap.
  countAlong(all, marked, binWidth, report = this.latest) {
    all.fill(0);
    marked.fill(0);
    if (!report) return;
    const { columns, binWidth: width } = report;
    const last = all.length - 1;
    for (let n = 0; n < columns.length / 4; n += 1) {
      const number = columns[n * 4];
      if (number === 0) continue;
      const from = Math.max(n * width, report.pistonX);
      const to = Math.max((n + 1) * width, from + 1e-9);
      for (let bin = Math.min(last, Math.floor(from / binWidth)); bin <= last && bin * binWidth < to; bin += 1) {
        const share = (bin === last ? to : Math.min(to, (bin + 1) * binWidth)) - Math.max(from, bin * binWidth);
        all[bin] += (number * share) / (to - from);
        marked[bin] += (columns[n * 4 + 1] * share) / (to - from);
      }
    }
  }

  // Mean place of the freshly marked molecules, or -1 without any.
  meanMark(report = this.latest) {
    let sum = 0;
    let place = 0;
    for (let n = 0; report && n < report.columns.length / 4; n += 1) {
      sum += report.columns[n * 4 + 2];
      place += report.columns[n * 4 + 2] * (n + 0.5) * report.binWidth;
    }
    return sum > 0 ? place / sum : -1;
  }

  // Share of the area covered by discs.
  get packing() {
    return packing(this.density, this.diameter);
  }

  // Pressure over that of molecules that pass through each other.
  get stiffness() {
    return this.colliding ? compressibility(this.packing) : 1;
  }

  get theorySpeed() {
    return soundSpeed(this.temperature, this.packing);
  }

  get freePath() {
    if (this.collisionRate <= 0) return Infinity;
    return (this.count * Math.sqrt((Math.PI / 2) * this.temperature)) / (2 * this.collisionRate);
  }

  // A starting state for tests: equal speeds in random directions.
  setSpeeds(speed) {
    this.pass("equal", { uState: this.read.state, uSpeed: speed }, this.write.plain);
    this.swap();
    this.temperature = speed ** 2 / 2;
    this.hottest = this.temperature;
  }

  // Reads all molecules back, five numbers each; slow, for tests.
  molecules() {
    const pixels = this.glx.readPixels(this.read.plain);
    const found = [];
    for (let n = 0; n < pixels.length; n += 4) {
      if (pixels[n] === 0) continue;
      const tag = (pixels[n] < 0 ? 1 : 0) + (pixels[n + 1] < 0 ? 2 : 0);
      found.push(Math.abs(pixels[n]), Math.abs(pixels[n + 1]), pixels[n + 2], pixels[n + 3], this.levels[tag]);
    }
    return Float32Array.from(found);
  }

  strays() {
    const { gl } = this.glx;
    const { total, top, targets } = this.stray;
    const values = new Float32Array(4);
    gl.bindFramebuffer(gl.FRAMEBUFFER, targets.find((target) => target.texture === total).fbo);
    gl.readPixels(top[0], top[1], 1, 1, gl.RGBA, gl.FLOAT, values);
    return values[0] + values[1] + values[2] + values[3];
  }

  // ---------------------------------------------------------------- drawing

  // Over whatever is in `target` (null: the canvas) already; see gas-gpu-view.js.
  draw(frame, target = null, ratio = 1) {
    this.view ||= new GasView(this.glx);
    this.view.draw(this, frame, target, ratio);
  }

  // The texture with all molecules, for drawing.
  get picture() {
    return { texture: this.read.state, widthBits: WIDTH_BITS, count: WIDTH * this.space.rows };
  }

  // ----------------------------------------------------------------- basics

  use(name, values) {
    this.glx.use(programOf(this.glx, PROGRAMS[name]), values);
  }

  pass(name, values, target) {
    const { gl } = this.glx;
    this.use(name, values);
    gl.bindFramebuffer(gl.FRAMEBUFFER, target.fbo);
    gl.viewport(target.x || 0, target.y || 0, target.width, target.height);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
  }

  clear(target) {
    const { gl } = this.glx;
    gl.bindFramebuffer(gl.FRAMEBUFFER, target.fbo);
    gl.viewport(0, 0, target.width, target.height);
    gl.clearBufferfv(gl.COLOR, 0, [0, 0, 0, 0]);
  }

  dispose() {
    const { glx } = this;
    const { gl } = glx;
    for (const { sync, buffer } of this.waiting) {
      gl.deleteSync(sync);
      gl.deleteBuffer(buffer);
    }
    this.spare.forEach((buffer) => gl.deleteBuffer(buffer));
    this.waiting = [];
    this.spare = [];
    this.view?.dispose();
    this.freeLists();
    this.freeState(this.read);
    this.freeTable();
    glx.dispose(this.totals, this.load, this.world, this.log);
  }
}

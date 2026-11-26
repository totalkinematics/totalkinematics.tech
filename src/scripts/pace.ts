/** How the recorded run is paced on screen, for the stage and for the console when it plays alone. */

/** The part of the run at the table plays in about this many seconds, however long the robot took. */
const SCREEN_SECONDS = 24;

/** Seconds of screen time the last frame holds before the run starts over. */
export const HOLD = 3;

/** Seconds of run time that pass in one second on screen, for a stretch of run `span` seconds long. */
export const runRate = (span: number) => Math.max(1, span / SCREEN_SECONDS);

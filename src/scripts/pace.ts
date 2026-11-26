/** How the recorded run is paced on screen, for the stage and for the console when it plays alone. */

/** The run plays in about this many seconds, however long the robot took. */
const SCREEN_SECONDS = 38;

/** Seconds of screen time the last frame holds before the run starts over. */
export const HOLD = 3;

/** Seconds of run time that pass in one second on screen. */
export const runRate = (duration: number) => Math.max(1, duration / SCREEN_SECONDS);

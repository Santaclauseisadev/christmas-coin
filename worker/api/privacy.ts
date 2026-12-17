import {handleSchedule} from "@vercel/schedules";
import {runScheduled} from "../src/scheduled.js";

export const maxDuration = 300;

export const POST = handleSchedule(async () => {
  await runScheduled("privacy");
});

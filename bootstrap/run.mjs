import { PrismaClient } from "@prisma/client";
import { fetchArtifactsSkills, seedDemo, seedTrial } from "./seed.mjs";

// `run.mjs trial`: a trial instance without the demo company (trial/compose.yaml).
const trial = process.argv[2] === "trial";
const db = new PrismaClient();
try {
  await (trial ? seedTrial : seedDemo)(db, process.env);
  if (trial && !(await fetchArtifactsSkills(db))) console.warn("Weldall has not fetched the artifacts skills yet; it tries again on later requests.");
  console.log(trial ? "Model relay and trial defaults configured." : "Demo resources and restricted public-reader group configured.");
} catch (error) {
  // Database errors may include connection credentials or provider data; the seed's own
  // checks throw plain Errors that name no value.
  console.error(
    error?.constructor === Error
      ? `Demo bootstrap failed: ${error.message}`
      : "Demo bootstrap failed. Check required configuration and object ownership in the dedicated demo database.",
  );
  process.exitCode = 1;
} finally {
  await db.$disconnect();
}

import { UserError } from "../lib/errors.ts";

export class RunSubmissionConflict extends UserError {}

export class RunNoteConflict extends UserError {}

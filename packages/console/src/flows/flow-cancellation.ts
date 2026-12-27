/** Cancellation marked the FlowRun `cancelled` but at least one node cleanup
 *  failed; the run may still own a browser/script and the caller should retry. */
export class FlowCancellationIncompleteError extends Error {
  readonly failures: readonly string[];

  constructor(failures: readonly string[]) {
    super(`Flow cancellation incomplete: ${failures.join("; ")}`);
    this.name = "FlowCancellationIncompleteError";
    this.failures = [...failures];
  }
}

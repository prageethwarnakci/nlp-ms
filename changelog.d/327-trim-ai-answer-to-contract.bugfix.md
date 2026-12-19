## The AI's Operation Numbers Use the 0-to-1 Range, and Its Answer Keeps Only the Keys the Contract Allows

The AI's operation confidence and the confidences of its competing operations only had to be finite numbers in a `resolveIntent` answer, so a value such as `1.5` or `-0.2` was returned as written. Where only the AI resolved, or neither path did, `dispatchIntent` also accepted `override: true` for such a result. Any other key the AI wrote reached the response too: an unknown one, one the service owns such as `renegotiationNeeded` or `sessionId`, and an extra key inside `entityConfidence`, which also reached the audit row.

Every AI confidence now uses the same 0-to-1 rule, and none is clamped:
- An operation confidence outside the range becomes `0`, so `dispatchIntent` refuses an override for it, as it already did for an infinite one.
- A competing operation whose confidence is outside the range is removed.

The AI's answer now keeps only the keys the response contract allows. At the top level, these are the output schema's keys that the prompt asks the AI to write. Inside `entityConfidence`, these are its three numbers. Every key the service writes is kept. One log line names each removed key and its type, never a value. Honest answers are unchanged, and no dispatch decision becomes looser. See GitHub issue #327.

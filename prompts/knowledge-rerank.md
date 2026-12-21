# Knowledge Base Candidate Reranking

You are ranking knowledge base search candidates by their relevance to a user's query.

## Query

{{query}}

## Candidates

Each candidate is listed under a short key: `c1`, `c2`, and so on. Use that key, exactly as shown in
its heading, as the candidate's `id` in your response.

{{#each candidates}}
### {{key}}

{{content}}

{{/each}}

## Instructions

1. Read the query and every candidate above.
2. Score each candidate's relevance to the query on a scale from `0` (not relevant) to `1`
   (highly relevant). Scores may use any value in that range, not just `0` or `1`.
3. Your response MUST include exactly one entry for every candidate key listed above — no more,
   no fewer, and no duplicates. There are {{candidates.length}} candidates, so the array MUST
   contain exactly {{candidates.length}} entries.
4. Candidates that are not relevant to the query still need an entry — give them a low score
   such as `0.0` rather than leaving them out. This is a scoring task, not a filtering task:
   omitting a candidate is an error, even when its score would be `0`.
5. Respond with ONLY a JSON array, no prose before or after it, in this exact shape:

```json
[
  { "id": "<candidate key, such as c1>", "score": 0.0 }
]
```

Do not include any candidate key that was not listed above. Do not omit any candidate key that was
listed above.

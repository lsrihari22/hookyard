# Design notes

## Data model

| Table | Holds |
|---|---|
| `projects` | A customer and the hash of their API key |
| `endpoints` | A receiver URL, its encrypted secret, its limit and its circuit breaker state |
| `events` | What happened, with the payload stored as text |
| `deliveries` | One event going to one endpoint. This table is the queue |
| `attempts` | One row for each HTTP request made, or cut short by a crash |

The payload is stored as text, not `jsonb`. PostgreSQL reorders keys in `jsonb`, and the signature covers exact bytes.

## Life of a delivery

```mermaid
stateDiagram-v2
  [*] --> pending
  pending --> delivering: claimed, lease starts
  delivering --> succeeded: 2xx
  delivering --> pending: failed, attempts left
  delivering --> pending: lease expired
  delivering --> dead: no attempts left
  dead --> pending: replay
  succeeded --> pending: replay
```

## Why PostgreSQL is the queue

Saving the event and queueing its deliveries must both happen or neither. In one database that is one transaction. With a
separate broker, a crash between the two writes loses an event or sends one that was never saved, and fixing that needs an
outbox table, which is a queue in PostgreSQL anyway. The cost is throughput: a dedicated broker would go further.

## Claiming work

`claim` runs three statements in one `READ COMMITTED` transaction:

1. Lock endpoints that have due work and seem to have room, using `FOR NO KEY UPDATE SKIP LOCKED`.
2. Record when each was last claimed, so the next claim starts with the ones that waited longest.
3. Count what each endpoint has in progress and claim up to its limit.

The room check in step 1 can be slightly out of date. It is only there so that full endpoints don't use up the batch and leave
others waiting. Step 3 makes the real decision. It also keeps each project within its share of the worker.

In `READ COMMITTED` every statement gets a new snapshot. If steps 1 and 3 were one statement, its snapshot could be older
than the lock, so it could miss another worker's claim and go over the limit.

`FOR UPDATE` would also be correct, but it blocks inserts into `deliveries`, because the foreign key check needs a shared lock
on the endpoint. Publishing would wait for claiming. `FOR NO KEY UPDATE` doesn't conflict.

## Leases

The lease (45 s) is longer than the request timeout (15 s), so a healthy worker finishes in time and needs no heartbeat.
A crash uses up one attempt, so an event that somehow crashes workers can't loop forever.

A request can also end in ways that never produce a normal response, such as a `101` protocol switch. Every path has to free the
worker's slot, so the sender also has a hard time limit.

## Deleting an endpoint

Deleting marks the row and hides it. Workers then remove its deliveries in batches. Removing everything at once would hold locks
for as long as it takes, and an event published at that moment would wait and then fail.

## Circuit breaker

After 5 failures in a row the endpoint is paused for 30 seconds, doubling up to an hour. When the pause ends, one request is
allowed. Success resets everything; failure starts a longer pause. Waiting deliveries don't use up attempts meanwhile.
A crashed worker doesn't count as an endpoint failure, because the receiver did nothing wrong.

## Retry timing

`delay = min(12 h, 5 s × 4^(attempt − 1))`, then a random point in the upper half of that. The spread stops a recovered
receiver from being hit by every retry at once. `Retry-After` can lengthen the wait, up to the same cap.

## Blocking private addresses

- The check runs inside the DNS lookup used by the connection itself, so there is no gap between checking and connecting.
- If any address of a hostname is private, the request is refused.
- Lookups don't use the system resolver. That one runs on four threads, so a few names that never answer would block everyone.
- The error shown to the user doesn't include the address, because that would reveal internal network details.
- IPv6 is allowed only from the public range, minus special blocks, instead of listing everything bad.

`ALLOW_PRIVATE_TARGETS=true` turns this off for local development. The default is off.

## What I would do next

- Save successful results in batches, to cut database work per delivery.
- Share capacity between projects by weight instead of a fixed half.
- Partition `attempts` by day, so old data can be dropped instead of deleted.
- Email the owner when an endpoint stays broken.

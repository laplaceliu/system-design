# English Phrasebook for System Design Interviews

Knowing the architecture is only half the battle—expressing your reasoning concisely in natural English keeps the conversation collaborative and confident.

## 1. Opening & Clarifying Requirements

- *"Before diving into the architecture, I'd love to clarify a few requirements so we're aligned on scope."*
- *"To keep us focused for the next 45 minutes, how about we prioritize X and Y, and treat Z as out of scope for now?"*
- *"On the non-functional side, are we optimizing more for low latency and high availability, or is strict consistency critical here?"*
- *"Just to confirm my assumptions—are we targeting global users, or a single region to start?"*

## 2. Driving Estimation Without Getting Bogged Down

- *"Let me do a quick back-of-the-envelope calculation to get a sense of our bottlenecks—feel free to correct any assumptions."*
- *"I'll round these numbers to keep the math clean; we mainly care about the order of magnitude."*
- *"The big takeaway from these numbers is that our system is 100:1 read-heavy, which immediately points to aggressive caching."*

## 3. Signposting & Checking In

- *"Now that we agree on the API and data model, I'll sketch a minimal end-to-end design first, and then we can stress-test the bottlenecks."*
- *"Let me trace a write request from the client all the way to storage, and then do the same for reads."*
- *"How does this high-level flow look so far? Any areas you'd like me to zoom into next?"*

## 4. Presenting Trade-offs Clearly

- *"There are two main ways we could approach this: Option A gives us ..., while Option B trades ... for ...."*
- *"Given our requirement for sub-50ms reads, I'd lean toward Option B—the main downside is ..., which we can mitigate by ...."*
- *"If we were operating at 10x this scale, I'd revisit this decision and move toward ...."*

## 5. Handling Pushback & Buying Thinking Time

- *"That's a great catch—let me think through that edge case for ten seconds."*
- *"You're right, that introduces a race condition if two requests arrive concurrently. Here's how we can make it safe..."*
- *"I haven't worked with that specific tool in production, so let me reason from first principles about the properties we need."*

## 6. Wrapping Up

- *"With a few minutes left, let me briefly touch on how I'd operate this in production—specifically metrics, alerts, and failure modes."*
- *"If we had another 15 minutes, the next bottlenecks I'd explore are multi-region active-active failover and abuse prevention."*

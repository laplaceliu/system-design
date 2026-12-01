# 13. Design a Ride-Sharing Service (Uber)

> **Prompt:** *"Design a real-time ride-sharing service like Uber or Lyft that tracks millions of moving drivers, shows nearby available cars on a rider's map, matches riders to the best nearby driver, and manages the trip lifecycle end to end."*

<PracticeBar
  difficulty="Hard"
  level="Senior / Staff (L5–L6)"
  duration="45 min"
  :topics="[
    'Geospatial Indexing (H3 / Geohash)',
    'High-Frequency Location Ingestion',
    'Nearby Driver K-Ring Search + ETA',
    'Dispatch Matching & Distributed Locks',
    'Trip State Machine & Durability',
    'Surge Pricing & City Sharding'
  ]"
/>

---

## Phase 1: Clarify Requirements & Scope (0–5 min)

<Dialogue speaker="interviewer" time="00:00">

Hi! Today let's design a ride-sharing service like Uber or Lyft—focusing on **real-time driver location tracking, finding nearby drivers, and matching a rider with a driver**. Where would you like to start?

</Dialogue>

<Dialogue speaker="candidate" time="00:30">

Super fun problem—it combines high-frequency geospatial writes with strict transactional dispatch matching! Let me clarify scope first.

On **functional requirements**:
1. **Driver Location Streaming**: Online drivers send GPS coordinates (`lat, lng`) continuously every few seconds.
2. **Nearby Drivers & ETA**: When a rider opens the app, show nearby available drivers on the map and provide an upfront fare/ETA estimate.
3. **Ride Request & Dispatch Matching**: Rider requests a ride → system finds the best nearby available driver, offers them the trip (say 15 seconds to accept/decline), and if declined, cascades smoothly to the next best driver.
4. **Trip Lifecycle Tracking**: Once matched, both rider and driver see live trip status (`MATCHED -> ARRIVING -> IN_PROGRESS -> COMPLETED`) and real-time driver coordinates.
5. Should we treat **payments**, **driver onboarding**, and **shared carpooling (UberPool)** as out of scope so we can go deep on **geospatial indexing, location ingestion, and dispatch**?

</Dialogue>

<Dialogue speaker="interviewer" time="01:55">

Yes—keep payments, onboarding, and carpooling out of scope. Focus deeply on **high-frequency GPS ingestion**, **geospatial indexing**, **dispatch matching without double-dispatching**, and **live trip tracking**.

</Dialogue>

<Dialogue speaker="candidate" time="02:35">

Got it. On the **non-functional side**:
- Scale: How many active drivers online concurrently, and how many ride requests per day?
- Freshness & Latency: Driver locations should be fresh within **3–5 seconds**; nearby driver queries under **100–200 ms**; dispatch matching within **a few seconds**.
- Consistency: A single driver must **never be dispatched to two riders simultaneously** (strict exclusivity on driver assignment!).

</Dialogue>

<Dialogue speaker="interviewer" time="03:20">

Assume **2 million active drivers online at peak** sending GPS pings every **4 seconds**, and **20 million completed rides/day** across major cities globally. Matching must never double-assign a driver, and location updates must stay fresh with high availability.

</Dialogue>

<Dialogue speaker="candidate" time="03:55">

Awesome numbers! Here's my roadmap:
1. Quick **location-write QPS & memory estimation**.
2. **Geospatial indexing choice (H3 vs. Geohash vs. QuadTree)** & **API/data model**.
3. **High-level architecture (`Whiteboard v1`)**.
4. **Deep dives** into:
   - **High-frequency GPS ingestion** (500K writes/sec without melting a database!),
   - **Dispatch matching, ETA ranking & preventing double-dispatch**,
   - **City-based sharding, boundary cells & live rider tracking**.
5. **Production ops & wrap-up**.

</Dialogue>

<CoachNote title="Separating Ephemeral Location State from Durable Trip State">

Notice the two completely different data workloads here:
1. **Driver GPS coordinates**: **500K writes/sec**, ephemeral (stale after 10 seconds!) → belongs purely **in RAM (sharded Redis / in-memory H3 index)**.
2. **Trip State Machine**: **~1,000 writes/sec**, mission-critical durable record → belongs in **ACID PostgreSQL**.

Calling out that split early unlocks a razor-sharp architecture.

</CoachNote>

---

## Phase 2: Back-of-the-Envelope Estimation (5–10 min)

<Dialogue speaker="candidate" time="05:00">

Let's size our two distinct workloads:

- **Location Update Write QPS (The Monster Write Load)**:
  - `2,000,000 active drivers / 4 seconds` = **500,000 GPS updates/sec** sustained at peak!
  - Memory footprint of ALL 2M active drivers:
    Each driver entry (`driver_id` 8B + `lat` 8B + `lng` 8B + `h3_cell` 8B + `status` 1B + `ts` 8B ≈ 64 bytes with overhead):
    `2M × 64 bytes` ≈ **128 MB of RAM total!**
    **Huge insight**: Even with 500K writes/sec, the *entire world's live driver positions* fit in **< 1 GB of RAM**—so we should serve live geospatial state purely **in memory** (never hammering disk-based SQL on every GPS ping!), and shard by **city/region** to handle the 500K write QPS!
- **Trip Creation / Matching QPS**:
  - `20M rides/day / 100,000` = **200 ride requests/sec** average, **~1,000 ride requests/sec** peak (New Year's Eve / rush hour).
  - Totally comfortable for **regionally sharded PostgreSQL**!

Key takeaways:
1. **500K GPS writes/sec** → in-memory sharded geospatial index (e.g., **Redis Cluster or custom in-memory H3 Location Service**), persisted asynchronously only as sampled trip breadcrumbs to Kafka/Cassandra for safety/billing replay.
2. **Geographic locality**: A rider in Tokyo *never* matches with a driver in New York—**sharding every tier by `city_id` / region** makes horizontal scaling trivial!

</Dialogue>

<Dialogue speaker="interviewer" time="08:40">

That "2M drivers = 128 MB RAM at 500K writes/sec" insight immediately justifies an in-memory location index. Walk me through your geospatial index choice and APIs.

</Dialogue>

---

## Phase 3: Geospatial Index, API & Data Model (10–15 min)

<Dialogue speaker="candidate" time="09:20">

### Why Uber H3 (Hexagonal Grid) Over QuadTree or Geohash
Let's compare the three main geospatial indexes (see [Geospatial Indexing](/building-blocks/geospatial-indexing)):

- **QuadTree**: Great for *static* POIs (Yelp restaurants), but moving 500K drivers/sec causes constant tree node splits, merges, and write locks!
- **Geohash (Base32 rectangular grid)**: Cheap `O(1)` coordinate→string computation, *but* square cells have distorted corner distances (`√2` farther than edge neighbors) and distortion near poles.
- **Uber H3 (Hierarchical Hexagonal Grid)** *(My recommendation)*:
  - Computing a driver's H3 cell ID (`latLngToCell(lat, lng, res=8)` ≈ 0.46 km² hexagon) is **pure O(1) CPU math**—zero tree locking!
  - Every hexagon has **6 equidistant neighbors** (`gridDisk(cell, k)`), making expanding radius searches (`k=1` → 7 cells, `k=2` → 19 cells) clean and uniform—and ideal for smooth **surge pricing heatmaps**!

### Core APIs
1. **Driver Location Ping** (persistent WebSocket or gRPC stream):
   `{ "driver_id": "d_88", "lat": 37.7749, "lng": -122.4194, "ts": 1733011200, "status": "AVAILABLE" }`
2. **Request Ride**:
   `POST /api/v1/trips` (with `Idempotency-Key`)
   Body: `{ "rider_id": "r_12", "pickup": {lat, lng}, "dropoff": {lat, lng}, "vehicle_type": "STANDARD" }`
   Returns `202 Accepted` with `{ "trip_id": "t_901", "status": "MATCHING" }`.
3. **Driver Accept / Decline Offer**:
   `POST /api/v1/trips/{trip_id}/offers/{offer_id}/accept`

### Data Model
- **In-Memory Location Store (Sharded by City / H3 Region)**:
  - `cell_drivers:{h3_cell_res8}` → Hash/Set of `driver_id -> {lat, lng, ts, vehicle_type}` (auto-evict entries older than 15s!).
  - `driver_state:{driver_id}` → `{h3_cell, status: AVAILABLE | OFFERED | ON_TRIP, current_trip_id}`.
- **Durable Trip Store (PostgreSQL, sharded by `region_id`)**:
  ```sql
  Table: trips
  ------------------------------------------------------------------
  trip_id          BIGINT        PRIMARY KEY
  rider_id         BIGINT        NOT NULL
  driver_id        BIGINT        NULL
  status           ENUM('MATCHING', 'ASSIGNED', 'ARRIVING', 'IN_PROGRESS', 'COMPLETED', 'CANCELLED')
  pickup_lat       DOUBLE PRECISION
  pickup_lng       DOUBLE PRECISION
  dropoff_lat      DOUBLE PRECISION
  dropoff_lng      DOUBLE PRECISION
  fare_cents       INT
  created_at       TIMESTAMP
  updated_at       TIMESTAMP
  ```

</Dialogue>

<Dialogue speaker="interviewer" time="13:45">

Clean separation between the ephemeral H3 memory index and durable PostgreSQL trip state. Sketch out the v1 architecture.

</Dialogue>

---

## Phase 4: High-Level Architecture (15–25 min)

<Dialogue speaker="candidate" time="14:30">

Let me draw **Whiteboard v1** showing Driver Location Ingestion, Nearby Search, Dispatch Matching, and Live Trip Updates.

</Dialogue>

<Whiteboard
  version="Whiteboard v1"
  title="Baseline Ride-Sharing Architecture (Location Index + Dispatch Engine)"
  caption="Drivers stream GPS via WebSockets into an in-memory H3 Location Service; Dispatch Service queries nearby cells, ranks candidates by road ETA, and pushes offers to drivers."
>

```mermaid
flowchart TB
    Driver["Driver App"] <-->|"WebSocket (GPS 4s + Ride Offers)"| EdgeGW["Real-Time Edge Gateway (WebSocket)"]
    Rider["Rider App"] <-->|"HTTPS + WebSocket (Live Map)"| EdgeGW

    EdgeGW -->|"500K GPS/sec"| LocSvc["Location Ingestion Service"]
    LocSvc -->|"Update H3 cell (in-memory)"| GeoIdx[("Sharded H3 Index (Redis / In-Memory)")]
    LocSvc -.->|"Sampled breadcrumbs"| Kafka[["Kafka: location_history"]]

    EdgeGW -->|"POST /trips"| TripSvc["Trip & Dispatch Service"]
    TripSvc -->|"1. Persist MATCHING"| TripDB[("PostgreSQL (Sharded by Region)")]
    TripSvc -->|"2. Query H3 k-ring"| GeoIdx
    TripSvc -->|"3. Compute Road ETAs"| ETA["Routing / ETA Service (OSRM / Valhalla)"]
    TripSvc -->|"4. Push Ride Offer"| EdgeGW
```

</Whiteboard>

<Dialogue speaker="candidate" time="17:45">

Tracing a ride from open-app to pickup:
1. Drivers continuously stream GPS pings over their persistent WebSocket to the **Edge Gateway → Location Ingestion Service**, updating their H3 cell in the **Sharded H3 Index** in <1 ms (and asynchronously pushing sampled breadcrumbs to Kafka for safety/dispute records).
2. Rider requests a ride → **Trip Service** creates a `MATCHING` row in PostgreSQL and invokes **Dispatch**.
3. **Dispatch** computes the pickup's H3 cell (`res 8`), queries the **center hexagon + surrounding rings (`gridDisk(cell, k=2)` = 19 hexagons)** from the H3 Index to grab ~30–50 nearby `AVAILABLE` drivers.
4. Straight-line Haversine distance can be misleading (a driver 200m away across a river or highway takes 12 minutes to reach you!). So Dispatch passes the top ~15 closest drivers to the **Routing / ETA Service** (running Contraction Hierarchies / OSRM over the city road graph) to rank candidates by **actual driving ETA**.
5. Dispatch offers the ride to the #1 driver over WebSocket; once accepted, Trip transitions to `ASSIGNED` and streams the driver's live GPS updates straight to the rider's screen!

How does v1 look before we stress-test **double-dispatch race conditions**, **500K GPS ingestion & cell-crossing updates**, and **surge pricing / failed offers**?

</Dialogue>

<Dialogue speaker="interviewer" time="20:30">

Really solid baseline—especially highlighting straight-line distance vs. real road ETA across rivers/highways! Let's dig into three tough areas:
1. **Preventing Double-Dispatch**: Two riders request a ride at the exact same millisecond in downtown SF and the same #1 driver pops up for both—how do you guarantee **zero double-assignment** and handle a driver ignoring an offer?
2. **500K GPS Writes/Sec**: When a driver moves across an H3 hexagon boundary, how do you update the index atomically without ghost duplicates—and how do you prevent stale crashed driver apps from lingering forever?
3. **Real-Time Surge Pricing & City Partitioning**: How do you compute dynamic surge multipliers per neighborhood without overloading the matching engine?

</Dialogue>

---

## Phase 5: Deep Dives & Bottlenecks (25–40 min)

### Deep Dive 1: Atomic Dispatch Locking & Offer Cascade

<Dialogue speaker="candidate" time="21:30">

If two Dispatch workers concurrently select Driver #88 and push offers to their phone simultaneously, Driver #88 could accept both—creating a broken UX and double-assigned trip!

**Solution: Short-TTL Driver Offer Lease (Atomic Redis Lock + Durable DB Assignment)**

1. **Reserving the Driver During the 15-Second Offer Window**:
   - Before pushing an offer to Driver #88, Dispatch attempts an atomic **Offer Lease** in Redis:
     `SET driver_lock:d_88 "{trip_id}:{offer_id}" NX EX 20` (15s UI countdown + 5s network grace buffer!).
   - If Rider A's Dispatch worker acquires the lock first, Rider B's Dispatch worker immediately gets `nil` (already locked!) and **moves instantly to the #2 ranked driver**—zero waiting!
   - While locked, Driver #88 is excluded from other dispatch offers.
2. **Handling Accept, Decline, or Timeout**:
   - **Accept**: Driver clicks Accept → Dispatch verifies `driver_lock:d_88 == "{trip_id}:{offer_id}"`, runs an atomic PostgreSQL transaction updating `trips SET status = 'ASSIGNED', driver_id = 88 WHERE trip_id = $1 AND status = 'MATCHING'` (preventing double-matching if the rider cancelled at the exact same second!), and marks `driver_state:d_88 = ON_TRIP` (removing them from the `AVAILABLE` H3 pool!).
   - **Decline**: Immediately release `driver_lock:d_88` (using a Lua compare-and-delete script so we never delete another trip's lock!) and offer to the next ranked driver.
   - **Timeout (Driver ignores phone / lost signal)**: After 20s, the Redis lease auto-expires cleanly and Dispatch cascades to Driver #2! If a driver times out 3 times in a row, mark them `OFFLINE` so we stop wasting riders' time!
3. **Expanding Search Radius (Batched / Ring Expansion)**:
   - If no drivers exist in `k = 2` (~1.5 km), Dispatch expands to `k = 4` (~3 km) and re-ranks. In mega-rush hour, Uber even uses **Batched Global Matching** (collecting rider requests & drivers over a 2-second window and solving a **bipartite min-ETA matching** problem instead of greedy first-come-first-served—lowering average pickup ETA citywide by 10–15%!).

</Dialogue>

<Whiteboard
  version="Whiteboard v2"
  title="Race-Free Dispatch State Machine & Atomic Driver Offer Lease"
  caption="Atomic Redis NX leases prevent simultaneous offers to the same driver; PostgreSQL guards final trip assignment against rider cancellation races."
>

```mermaid
flowchart TB
    RiderA["Rider A Request"] --> DispA["Dispatch Worker A"]
    RiderB["Rider B Request"] --> DispB["Dispatch Worker B"]

    DispA -->|"1. SET driver_lock:d_88 trip_A NX EX 20"| Lock[("Redis Driver Lease")]
    DispB -->|"1b. Lock Fails -> Skip to Driver #2"| Lock

    Lock -->|"Lock Acquired"| Offer["Push 15s Offer to Driver #88"]
    Offer -->|"Accepted"| PG[("PG Atomic Tx: MATCHING -> ASSIGNED")]
    Offer -->|"Declined / 20s Timeout"| Next["Release Lock & Cascade to Next Candidate"]
    PG -->|"Mark driver ON_TRIP"| GeoIdx[("Remove d_88 from Available H3 Pool")]
```

</Whiteboard>

<CoachNote title="Mentioning '2-Second Batched Bipartite Matching' = Staff-level shine">

Greedy matching (immediately giving the closest driver to Rider A) often forces Rider B—1 second later—to wait 12 minutes instead of 4. Briefly mentioning **2-second batched bipartite matching** (Hungarian / min-cost flow) shows real familiarity with how Uber's dispatch engine actually optimizes global ETAs.

</CoachNote>

### Deep Dive 2: High-Frequency Location Ingestion (500K Writes/Sec)

<Dialogue speaker="interviewer" time="27:30">

Now walk me through those **500,000 GPS pings/sec**. What happens when Driver #88 drives across an H3 hexagon boundary—or kills the app in a tunnel?

</Dialogue>

<Dialogue speaker="candidate" time="28:15">

Three clean techniques keep 500K writes/sec effortless and bug-free:

1. **Atomic Cell Migration (No Ghost Duplicates)**:
   - Each **City Shard** maintains `driver_cell:{driver_id} -> old_h3_cell`.
   - On a GPS ping, we compute `new_h3_cell = latLngToCell(lat, lng, res=8)`.
   - **90% of pings stay in the SAME hexagon** (a 0.46 km² cell takes ~30–60 seconds to drive across!)—so we simply overwrite `(lat, lng, ts)` in place!
   - Only when `new_h3_cell != old_h3_cell` do we run an atomic **Lua script / in-memory move**: `SREM cell:{old} d_88`, `SADD cell:{new} d_88`, `SET driver_cell:d_88 {new}`! That guarantees a driver **never appears in two hexagons simultaneously**!
2. **Handling Ghost / Crashed Drivers (Per-Driver TTL)**:
   - Store `ts` alongside each driver's coordinates and set a **15-second TTL** (or check `now - ts > 15s` on read + background sweeper every 10s). If a driver kills the app or drives into a dead zone, they vanish cleanly from dispatch candidates within 15 seconds.
3. **Adaptive Ping Rate (Saving Mobile Battery & Server Load)**:
   - **Idle/Parked `AVAILABLE` driver**: Ping every **10–15 seconds** (or only when GPS moves >20 meters!).
   - **`ON_TRIP` / `ARRIVING` driver**: Ping every **2–4 seconds** so the rider watches a silky-smooth moving car icon on their map!
   - Cutting stationary driver pings easily trims ingestion QPS by **30–40%**!

</Dialogue>

### Deep Dive 3: City Sharding, Live Rider Tracking & Surge Pricing

<Dialogue speaker="interviewer" time="33:15">

Last deep dive: how do you **shard globally across cities**, stream live driver movement to the matched rider efficiently, and power **neighborhood surge pricing**?

</Dialogue>

<Dialogue speaker="candidate" time="34:00">

**1. Geographic Cell / City Sharding**:
- Partition Location Service, H3 Index shards, and Dispatch clusters by **geographic region / `city_id`** (using coarse **H3 resolution-4 parent cells** as shard keys so even edge suburbs between two adjacent cities route deterministically!).
- Because riders and drivers in Tokyo never interact with London, every city scales linearly and outages stay blast-radius-isolated to one metro region!

**2. Live Rider Map Updates (Zero DB Reads)**:
- When a driver is `ON_TRIP` (matched to Rider #12), the **Location Ingestion Service** checks `driver_state:d_88 -> active_trip_id / rider_id` and publishes the live `(lat, lng, heading)` directly to a lightweight **Redis Pub/Sub channel `trip_loc:{trip_id}`** subscribed by Rider #12's **Edge Gateway**!
- Rider #12's app interpolates smoothly between 3-second GPS pings along the road polyline—zero database polling!

**3. Real-Time Surge Pricing Pipeline (Decoupled Stream)**:
- Never compute surge pricing synchronously inside the dispatch loop!
- Instead, both **Location Ingestion** (supply: available drivers per H3 res-7 cell) and **Trip Requests / App Opens** (demand: riders checking prices per H3 res-7 cell) emit events to **Kafka**.
- A **Flink streaming job** aggregates `(demand_count, supply_count)` per H3 hexagon + its 6 neighbors over **1–2 minute sliding windows** (smoothing hexagon edges so crossing the street doesn't jump from 1.0x to 3.0x!), writes surge multipliers to a **Surge Cache (Redis)**, and the Pricing Service reads `surge:{h3_res7}` in <1 ms!

</Dialogue>

<Whiteboard
  version="Whiteboard v3"
  title="Region-Sharded Platform with Live Trip Pub/Sub & Streaming Surge Engine"
  caption="Geographic sharding isolates city blast radius; Pub/Sub streams live trip locations to riders while Kafka + Flink computes smooth H3 surge multipliers."
>

```mermaid
flowchart TB
    subgraph MetroShard["Metro Region Shard (e.g., US-West / SF)"]
        GW["Edge WebSocket Gateways"] --> LocSvc["Location Ingestion (Adaptive Ping + Atomic H3 Move)"]
        LocSvc --> GeoIdx[("In-Memory H3 Res-8 Index")]
        LocSvc -->|"ON_TRIP live coords"| PubSub[["Redis Pub/Sub: trip_loc:{id}"]]
        PubSub --> GW

        GW --> Dispatch["Dispatch & Trip Engine (Offer Lease + Bipartite Match)"]
        Dispatch <--> GeoIdx
        Dispatch --> ETA["Road Graph ETA Service"]
        Dispatch --> TripDB[("Regional PostgreSQL (Trips)")]
    end

    LocSvc -.->|"Supply stream"| Kafka[["Kafka: geo_supply_demand"]]
    Dispatch -.->|"Demand stream"| Kafka
    Kafka --> Flink["Flink 2-Min Sliding Window (H3 Res-7 Smooth)"]
    Flink --> SurgeCache[("Redis Surge Multiplier Cache")]
    Dispatch -->|"Read surge (1ms)"| SurgeCache
```

</Whiteboard>

<CoachNote title="Why smoothing Surge over H3 cell + 6 neighbors matters">

Raw per-cell supply/demand ratios fluctuate wildly when 2 cars cross a boundary. Aggregating over `gridDisk(h3_res7, k=1)` (center + 6 equidistant hexagons) is literally why Uber invented H3!

</CoachNote>

---

## Phase 6: Wrap-up & Production Readiness (40–45 min)

<Dialogue speaker="interviewer" time="40:15">

With a few minutes left, what operational failure modes and core metrics would you watch most closely in production?

</Dialogue>

<Dialogue speaker="candidate" time="40:45">

Four critical operational guardrails:

1. **Key Production Metrics**:
   - **Match rate** (% of ride requests successfully matched) & **Time-to-Match (`p95`)**.
   - **Offer acceptance rate** & **ETA prediction accuracy** (predicted ETA vs. actual pickup time).
   - **Location ingestion lag** & **stale-driver eviction rate** (if stale evictions spike, mobile WebSockets are dropping!).
   - **Double-assignment count** (strict invariant monitor: **must equal 0!**).
2. **GPS Noise & Map Matching**:
   - Raw phone GPS bounces ±20–50m between tall downtown skyscrapers (*urban canyon effect*). Apply lightweight **Kalman filtering / road map-matching** on the client or ingestion tier so cars stay snapped cleanly to roads and don't appear on the wrong side of a one-way bridge!
3. **Graceful Degradation (New Year's Eve Surge)**:
   - If the **Routing/ETA Service** gets overloaded during midnight spikes, gracefully fall back from full road-graph ETA to **Haversine distance × city average speed** so ride matching never stops!
4. **Driver Offline / Mid-Trip Disconnects**:
   - If a driver loses cell signal mid-trip, keep the trip active in PostgreSQL, buffer GPS breadcrumbs locally on the driver's phone, and upload/reconcile final route distance when signal returns.

</Dialogue>

<Dialogue speaker="interviewer" time="43:40">

Urban-canyon map matching and graceful ETA fallback during New Year's Eve spikes are spot-on production instincts. Great interview!

</Dialogue>

---

## Summary

### 1. Final Architecture Overview

A real-time ride-sharing platform isolates **high-frequency ephemeral GPS state** from **transactional trip matching** across **geographically sharded metro regions**:

- **Geospatial Ingestion**: Drivers stream adaptive GPS pings over WebSockets to a **Location Ingestion Service** maintaining an **in-memory Uber H3 (resolution-8) index** (~128 MB for 2M drivers, atomic cell moves, 15s stale eviction).
- **Dispatch & Matching**: **Dispatch** queries `gridDisk(pickup_h3, k)` (center + neighboring hexagons), ranks candidates by **real driving ETA** (OSRM/Valhalla), prevents double-dispatch via **20s atomic Redis Offer Leases (`SET NX EX`)**, and commits final assignment atomically in **PostgreSQL**.
- **Live Tracking & Surge**: Matched `ON_TRIP` pings fan out directly to the rider's gateway via **Redis Pub/Sub**, while a decoupled **Kafka + Flink** stream computes hexagon-smoothed **surge multipliers** asynchronously.

### 2. Key Trade-offs Matrix

| Decision | Options Considered | Chosen Approach | Why |
| :--- | :--- | :--- | :--- |
| **Geospatial Index** | QuadTree vs. Geohash vs. Uber H3 | **Uber H3 (Res-8 dispatch, Res-7 surge)** | O(1) lock-free updates for 500K moving writes/sec, equidistant 6-neighbor rings, and smooth surge heatmaps. |
| **Location Storage** | Disk SQL DB vs. In-Memory Sharded Index + Async Kafka History | **In-Memory H3 Index + Async Breadcrumb Log** | 2M drivers fit in ~128 MB RAM while 500K writes/sec would crush disk-backed relational DBs. |
| **Candidate Ranking** | Straight-line Haversine vs. Road-Graph ETA | **H3 K-Ring Filter → Road-Graph ETA (Haversine Fallback)** | Avoids matching a car 200m away across a river/highway while degrading safely during traffic spikes. |
| **Double-Dispatch Prevention** | Uncoordinated push vs. Atomic Redis Offer Lease + PG State Guard | **Redis `SET NX EX 20` Lease + PG Conditional Update** | Instantly skips locked drivers with zero DB contention, auto-expires ignored offers, and guarantees zero double-booking. |
| **Cluster Sharding** | By `driver_id` vs. Geographic Metro / H3 Parent Cell | **Geographic Metro / H3 Parent Region** | Keeps all riders, drivers, and road graphs in one metro co-located and isolates outages by city. |

### 3. Reusable Design Patterns

1. **Ephemeral RAM Index + Durable State Machine Split**: Keep ultra-high-QPS transient telemetry (GPS, presence) purely in memory while reserving ACID databases for low-QPS durable state transitions (trips, orders).
2. **Neighbor-Ring Geospatial Query (`gridDisk`)**: Always query center cell + immediate rings to eliminate cell-boundary misses, then refine with exact distance/ETA.
3. **Short-TTL Lease + Compare-and-Delete**: Standard pattern for temporarily holding an exclusive resource (driver, seat, job) during a human-timeout window.
4. **Decoupled Streaming Analytics for Dynamic Pricing**: Compute surge/pricing heatmaps asynchronously via Kafka + Flink so pricing math never slows down dispatch.

### 4. Common Pitfalls & Interview Red Flags

- **Writing 500K GPS updates/sec directly into PostgreSQL**: Immediately saturates disk I/O and WAL for data that expires 4 seconds later.
- **Using a QuadTree for rapidly moving objects**: Rebalancing/locking tree nodes 500K times/sec becomes a severe bottleneck.
- **Querying only a single Geohash/H3 cell**: Misses an available driver sitting 15 meters away across a cell boundary!
- **Ranking drivers purely by Euclidean/Haversine distance**: Ignores rivers, one-way streets, and highway exits.
- **Forgetting to lock a driver during the 15-second offer window**: Allows two concurrent riders to receive offers from the exact same driver.

### 5. Useful English Phrases from This Interview

- *"At 500,000 GPS pings per second, the entire world's 2 million active drivers fit in under 200 MB of RAM—so live locations belong strictly in an in-memory H3 index, not a disk database."*
- *"Straight-line Haversine distance can be misleading across rivers or highways, so we filter by H3 k-ring first and rank the top 15 candidates by real road-graph ETA."*
- *"Before pushing a 15-second offer, Dispatch acquires an atomic 20-second Redis lease on the driver so concurrent riders immediately skip to the next candidate."*
- *"Moving a driver across hexagon boundaries uses an atomic remove-and-add so they never appear as ghost duplicates in two cells."*
- *"If our road-routing service overloads on New Year's Eve, Dispatch degrades gracefully to Haversine-estimated ETAs so ride matching stays up."*

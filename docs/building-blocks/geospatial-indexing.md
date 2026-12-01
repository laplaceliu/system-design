# Geospatial Indexing (Geohash, QuadTree & H3)

Standard 1D B+Tree indexes struggle with 2D proximity queries like *"find all drivers within 3 km of (lat, lng)"* because indexing `latitude` still scans millions of rows across all longitudes. Geospatial indexes map 2D coordinates into 1D hierarchical cells so nearby points share prefixes or neighboring buckets.

## Core Approaches Compared

| Index | Geometry | Resolution / Adaptivity | Update Cost | Best Fit |
| :--- | :--- | :--- | :--- | :--- |
| **Geohash** | Rectangular grid (Base32 string) | Fixed precision levels (e.g., length 6 ≈ 1.2 km × 0.6 km) | **O(1) — very cheap** (just recompute string) | High-frequency moving objects (Redis `GEO`, DynamoDB) |
| **QuadTree** | Recursive 4-way split tree | **Adaptive** — dense cities split deeper than rural deserts | Moderate (rebalancing/locking on frequent moves) | Mostly static POIs (Yelp restaurants, Google Maps places) |
| **Uber H3** | Hierarchical **hexagonal** grid | Fixed hierarchy (16 resolutions, e.g., res 8 ≈ 0.46 km²) | **O(1) — very cheap** | Ride-sharing dispatch, surge pricing heatmaps, uniform distance |
| **Google S2** | Spherical Hilbert curve cells | Fixed hierarchy over unit sphere (no pole distortion) | O(1) | Global mapping, accurate spherical area/containment queries |

## Why Hexagons (H3) Beat Squares for Proximity

In a square grid (Geohash / QuadTree), a cell has 4 edge neighbors at distance `d` and 4 corner neighbors at distance `√2 × d` (~1.41x farther). In a **hexagonal grid (H3)**, all 6 immediate neighbors are **equidistant** from the center cell—making radius searches (`k-ring(origin, k)`) cleaner and surge-pricing smoothing far more uniform.

## The Boundary Edge Case (Always Mention This!)

Two points standing 10 meters apart can fall on opposite sides of a Geohash/H3 cell boundary and have completely different hashes!

**Mandatory Fix**: Never query only the user's single cell. Always query the **center cell plus its immediate neighbors**:
- **Geohash**: Center cell + 8 surrounding neighbors (**9 cells total**).
- **H3**: `gridDisk(cell, k)` — center + 6 neighbors (`k=1`, 7 cells) or 19 cells (`k=2`).

Then compute the exact Haversine distance (or road ETA via routing engine) on the small candidate set returned from those neighboring cells.

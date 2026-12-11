"""Pure domain layer: no IO, no framework dependencies.

Modules
-------
- ``geo``: WGS-84 <-> GCJ-02 conversion and Haversine distance.
- ``codes``: 102-combination control-code alphabet, generation and validation.
- ``render_math``: AMap static-map projection, bbox selection, zoom, scale bar.
- ``scoring``: greedy-chain scoring with per-attempt boot-clock validation.
- ``state``: run/appeal/clock-review state transitions and leaderboard ranking.
"""

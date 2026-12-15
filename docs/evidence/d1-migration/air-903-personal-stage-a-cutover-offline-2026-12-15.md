# AIR-903 Stage A cutover — offline proof (15 Dec 2026)

Scratch SQLite only. `node tests/personal-stage-a-cutover.mjs` passed on this checkout: a safe one-fact delta catch-up replays clean, parity holds, the flip refuses without a sealed listing capability and when the ratings generation moves before the batch, and after the flip the typed reader and the consumer authority answer `d1`, the Stage A slice fence fails, a second flip is `already_open`, and a held marker is `unavailable` (`roll_forward_only`).

The private AIR-902 freeze (`/root/.air-freeze-20261215`, packageDigest `929e976fa0f4b37c828246c6a31a0f5f3257ce8eed494739d03830cd502087fa`) is not on this machine. The test uses the synthetic symbol, which the CLI and the operator cannot pass. No production read or write was made. The operator script was not executed.

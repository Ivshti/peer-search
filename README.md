# peer-search

Peer discovery for peer-wire-swarm. 

Supports
* DHT
* UDP trackers
* HTTP trackers
* HTTP URL to a line-separated list of peer IPs; keeps the request open until the server closes it, since the result is parsed line by line and directly added to the peer-wire-swarm

Basic example
```javascript
var PeerSearch = require("peer-search");

new PeerSearch(["dht:INFOHASH"], swarm, { 
  min: 50, // Turns peer searching on when waiting peers on the swarm are less than that
  max: 300, // Turns peer searching off when waiting peers on the swarm are more than that 
  peerId: "-XX0000-abcdefghijkl", // optional: peer id announced to trackers (20-byte Buffer, 20 chars or 40 hex chars)
  port: 6881 // optional: port announced to trackers
});
```

Without `peerId`/`port`, trackers are announced with the fixed id `01234567890123456789` and port 6881, as before.

Trackers are re-announced at the interval the tracker returns (clamped to 60 s - 24 h), with exponential backoff on
failures. While the swarm keeps asking for peers, each tracker gets a few early re-announces (1, 2, 4, 8, 16 min after
the previous one). The DHT lookup starts right away and runs again 1, 2, 4, 8 min after the previous lookup finished,
then every 15 min.

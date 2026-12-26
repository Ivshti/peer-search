var bittorrentDHT = require('bittorrent-dht')
var EventEmitter = require('events').EventEmitter
var dns = require('dns')

var DHT_LET_IT_RUN= 1500; // let it run 1500ms after pause; that allows us to 'stock up' on peers, for only one sec
// Lookups keep the 64 nodes closest to the info hash (bittorrent-dht's default k is 20; k also sizes the routing
// table buckets) and query 16 at a time. Measured on 56 live torrents, 2 regions, 2 time windows (paired, 95% CI):
// k64/c16 finds 1.18x [1.14-1.23] the peers of k40/c16 (which was 1.41x the old k20/c10), and weak-swarm lookups
// that find nothing drop from 12% to 4%, for ~207 instead of ~155 queries (~78 KB) per lookup. Concurrency above 16
// adds queries without more peers
var DHT_CONCURRENCY = 16;
var DHT_K = 64;
// Re-run the lookup while the swarm keeps asking for peers: 1, 2, 4, 8 min after the previous lookup
// finished, then every 15 min. (Before, `abort` was never cleared when a lookup finished, so a DHT
// source looked up only once per run/pause cycle.)
var DHT_RELOOKUP_LADDER = [60, 120, 240, 480, 900].map(function(s) { return s * 1000 });
// The ladder starts over only after the swarm was satisfied (paused) this long, as for trackers, so quick
// pause/run flapping can't turn re-lookups into a storm. (Before, the 1.5 s start delay was the only debounce.)
var DHT_LADDER_RESET_AFTER = 5 * 60 * 1000;

function DHT(infoHash)
{
	var self = this;
	EventEmitter.call(this);
	
	var dht = new bittorrentDHT({ concurrency: DHT_CONCURRENCY, k: DHT_K });
	// Ignore a query from the network that bittorrent-dht cannot handle
	var onquery = dht._onquery
	dht._onquery = function(query, peer) {
		try { onquery.call(dht, query, peer) } catch (err) {}
	}
	dht.on('error', function(err) { console.error('dht: ' + (err && err.message)) })
	// The socket is IPv4 only, but Node 17+ returns the IPv6 address of the bootstrap nodes first if the system does
	var socket = dht._rpc && dht._rpc.socket
	if (socket) socket._resolveAndQuery = function(peer, query, cb) {
		dns.lookup(peer.host, { family: 4 }, function(err, ip) {
			if (err) return cb(err)
			if (socket.destroyed) return cb(new Error('k-rpc-socket is destroyed'))
			socket.query({ host: ip, port: peer.port }, query, cb)
		})
	}
	var abort, abortTimer, inFlight = false, offline = false, lastDoneAt = 0, relookupStep = 0, gen = 0, pausedAt = 0;

	function finished() { inFlight = false; lastDoneAt = Date.now() }

	this.run = function() {
		if (pausedAt) {
			if (Date.now() - pausedAt >= DHT_LADDER_RESET_AFTER) relookupStep = 0
			pausedAt = 0
		}
		// run() again within the grace period after pause(): keep the lookup that is still going
		if (abortTimer) { clearTimeout(abortTimer); abortTimer = null }
		if (inFlight) return

		// a re-lookup (also after a pause) waits for the ladder gap after the previous lookup finished or was aborted
		if (lastDoneAt) {
			var gap = DHT_RELOOKUP_LADDER[Math.min(relookupStep, DHT_RELOOKUP_LADDER.length - 1)]
			if (Date.now() < lastDoneAt + gap) return
			relookupStep++
		}

		// Look up right away: with an empty routing table bittorrent-dht asks the bootstrap nodes directly,
		// which gets the first peers in ~0.3 s; waiting 1.5 s for the bootstrap first only delayed them
		self.numRequests++
		var g = ++gen
		inFlight = true
		abort = dht.lookup(infoHash, function(err, nodes) {
			if (g !== gen || !inFlight) return
			finished()
			// nobody answered, so we are probably offline: try again in a minute, and tell the others when it works again
			var wasOffline = offline
			offline = !!err || nodes === 0
			if (offline) relookupStep = 0
			else if (wasOffline) self.emit('online')
		})
	};

	// forget how long ago we started, the next run() looks up right away
	this.restart = function() { relookupStep = 0; lastDoneAt = 0 };

	this.pause = function() {
		if (!pausedAt) pausedAt = Date.now()
		if (inFlight && !abortTimer) {
			var g = gen
			abortTimer = setTimeout(function() {
				abortTimer = null
				if (g !== gen || !inFlight) return
				abort()
				finished()
			}, DHT_LET_IT_RUN)
		}
	};

	this.close = function(cb) {
		if (abortTimer) { clearTimeout(abortTimer); abortTimer = null }
		dht.destroy(cb);
	}

	dht.on('peer', function(p) { self.emit('peer', p.host+":"+p.port) })
};
DHT.prototype.__proto__ = EventEmitter.prototype;
module.exports = DHT;

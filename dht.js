var bittorrentDHT = require('bittorrent-dht')
var EventEmitter = require('events').EventEmitter

var DHT_LET_IT_RUN= 1500; // let it run 1500ms after pause; that allows us to 'stock up' on peers, for only one sec
// Lookups keep the 40 nodes closest to the info hash (bittorrent-dht's default k is 20; k also sizes the routing
// table buckets) and query 16 at a time. Measured on live swarms: ~1.6x the peers per lookup, ~13% more in weak
// swarms, in about the same time
var DHT_CONCURRENCY = 16;
var DHT_K = 40;
// Re-run the lookup while the swarm keeps asking for peers: 1, 2, 4, 8 min after the previous lookup
// finished, then every 15 min. (Before, `abort` was never cleared when a lookup finished, so a DHT
// source looked up only once per run/pause cycle.)
var DHT_RELOOKUP_LADDER = [60, 120, 240, 480, 900].map(function(s) { return s * 1000 });

function DHT(infoHash)
{
	var self = this;
	EventEmitter.call(this);
	
	var dht = new bittorrentDHT({ concurrency: DHT_CONCURRENCY, k: DHT_K });
	var abort, lookupDoneAt = 0, relookupStep = 0, gen = 0;

	this.run = function() {
		if (abort) {
			if (!lookupDoneAt) return // lookup still in progress
			var gap = DHT_RELOOKUP_LADDER[Math.min(relookupStep, DHT_RELOOKUP_LADDER.length - 1)]
			if (Date.now() < lookupDoneAt + gap) return
			relookupStep++
			abort = null
		}

		// Look up right away: with an empty routing table bittorrent-dht asks the bootstrap nodes directly,
		// which gets the first peers in ~0.3 s; waiting 1.5 s for the bootstrap first only delayed them
		self.numRequests++
		var g = ++gen
		lookupDoneAt = 0
		abort = dht.lookup(infoHash, function() { if (g === gen) lookupDoneAt = Date.now() })
	};

	this.pause = function() {
		if (abort) { setTimeout(abort, DHT_LET_IT_RUN); abort = null }
		relookupStep = 0
	};

	this.close = function(cb) {
		dht.destroy(cb);
	}

	dht.on('peer', function(p) { self.emit('peer', p.host+":"+p.port) })
};
DHT.prototype.__proto__ = EventEmitter.prototype;
module.exports = DHT;

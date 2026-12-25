var bittorrentDHT = require('bittorrent-dht')
var EventEmitter = require('events').EventEmitter

var DHT_WAIT = 1500;
var DHT_LET_IT_RUN= 1500; // let it run 1500ms after pause; that allows us to 'stock up' on peers, for only one sec
var DHT_CONCURRENCY = 10; 
// Re-run the lookup while the swarm keeps asking for peers: 1, 2, 4, 8 min after the previous lookup
// finished, then every 15 min. (Before, `abort` was never cleared when a lookup finished, so a DHT
// source looked up only once per run/pause cycle.)
var DHT_RELOOKUP_LADDER = [60, 120, 240, 480, 900].map(function(s) { return s * 1000 });

function DHT(infoHash)
{
	var self = this;
	EventEmitter.call(this);
	
	var dht = new bittorrentDHT({ concurrency: DHT_CONCURRENCY });
	var abort, wait, lookupDoneAt = 0, relookupStep = 0, gen = 0;

	this.run = function() {
		if (wait) return
		if (abort) {
			if (!lookupDoneAt) return // lookup still in progress
			var gap = DHT_RELOOKUP_LADDER[Math.min(relookupStep, DHT_RELOOKUP_LADDER.length - 1)]
			if (Date.now() < lookupDoneAt + gap) return
			relookupStep++
			abort = null
		}

		wait = setTimeout(function() {
			self.numRequests++
			var g = ++gen
			lookupDoneAt = 0
			abort = dht.lookup(infoHash, function() { if (g === gen) lookupDoneAt = Date.now() })
			wait = null
		}, DHT_WAIT);
	};

	this.pause = function() {
		if (wait) { clearTimeout(wait); wait = null }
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

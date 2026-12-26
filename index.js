var DHT = require("./dht");
var Tracker = require("./tracker");
var events = require("events");

module.exports = function peerSearch(sources, swarm, options) 
{
	var self = this;

	var uniq = { };

	// expose options
	self.options = options;

	// peer id and port announced to trackers; trackers fall back to the old fixed values when these are not set
	var trackerOpts = { peerId: options && options.peerId, port: options && options.port, endpoints: { } };

	var sources = sources.map(function setupSource(src) {
		if (typeof(src) !== "string") return;
		if (src.match("^dht:")) return new DHT(src.split(":")[1], options);
		if (src.match("^tracker:")) return new Tracker(src.slice("tracker:".length), trackerOpts, swarm.infoHash);
	})
	.map(function(x, i) { if (x) x.url = sources[i]; return x }) // Attach url to each one
	.filter(function(x) { return x });
	sources.forEach(function(x) { 
		x.numFound = 0
		x.numFoundUniq = 0
		x.numRequests = 0

		x.on("peer", function(addr) {
			if (! uniq[addr]) {
				x.numFoundUniq++
				uniq[addr] = true
			}
			x.numFound++
			if (addr[0] !== "[") swarm.add(addr)
		});
	});

	var running = false;
	this.run = function() { running=true; sources.forEach(function(x) { 
		// we can't have this now, because we changed the DHT implementation
		//if (sources.length > 2 && x.url.match("^dht")) x.queue.unshift(800); // wait 800ms for the DHT if we have a lot of sources
		x.run();
		x.lastStarted = new Date();
	}) };
	this.pause = function() { running=false; sources.forEach(function(x) { x.pause() }) };
	this.close = function() { sources.forEach(function(x) { 
		if (x.removeAllListeners) x.removeAllListeners();
		if (x.close) x.close();
	}) };
	this.stats = function() {
		return sources.map(function(x) { return { 
			numFound: x.numFound,
			numFoundUniq: x.numFoundUniq,
			numRequests: x.numRequests,
			url: x.url,
			lastStarted: x.lastStarted 
		} }) 
	};
	this.isRunning = function() { return running };

	this.run(); // All sources should be initialized paused

	var update = function() {
		var len = swarm.queued;
		if (swarm.paused) return running ? self.pause() : undefined; // swarm is paused, no point
		if (options.hasOwnProperty("min") && (len < options.min) && !running) return self.run();
		if (options.hasOwnProperty("max") && (len > options.max) && running) return self.pause();
	};
	// Did the swarm lose everything it had, e.g. because the computer slept or the network was away? Then don't wait for the regular
	// intervals, which can be half an hour by now. Only once per loss, so a torrent without peers doesn't cause extra requests
	var hadWires = false;
	var restartIfLost = function() {
		if (!hadWires || swarm.paused || swarm.wires.length || swarm.queued) return;
		hadWires = false;
		sources.forEach(function(x) { x.restart() });
	};
	swarm.on("wire", function() { hadWires = true });
	// That may have happened while still offline, and left the trackers in a long backoff
	sources.forEach(function(x) {
		x.on("online", function() {
			if (!running || swarm.wires.length) return;
			sources.forEach(function(y) { if (y !== x) { y.restart(); y.run() } });
		});
	});
	swarm.on("wire", update);
	swarm.on("wire-disconnect", update);
	swarm.on("resume", update);
	swarm.on("pause", update);
	// Call self.run() (if running) every 30s to re-try/boost some sources. If not running, check whether we should be: peers that fail
	// to connect emit none of the events above, so the queue can run empty without anyone noticing
	var runIntvl = setInterval(function() {
		restartIfLost();
		if (running) self.run();
		else update();
	}, 30*1000);
	
	// if needed we can use swarm._destroyed ?
	swarm.on("close", function() {
		swarm.removeAllListeners();
		self.pause(); 
		self.close(); sources = [];
		if (runIntvl) clearInterval(runIntvl);
	});
	
	swarm.peerSearch = self;
};

var trackerCli = require('bittorrent-tracker')
var EventEmitter = require('events').EventEmitter
var dns = require('dns')
var net = require('net')
var url = require('url')

var DEFAULT_INTERVAL = 30 * 60 * 1000
var MIN_INTERVAL = 60 * 1000
var MAX_INTERVAL = 24 * 60 * 60 * 1000
var BACKOFF_BASE = 30 * 1000
var BACKOFF_MAX = 30 * 60 * 1000

var hosts = {}

function clampInterval(ms)
{
    if (typeof ms !== 'number' || !isFinite(ms) || ms <= 0) return DEFAULT_INTERVAL
    return Math.min(Math.max(ms, MIN_INTERVAL), MAX_INTERVAL)
}

function resolveAnnounce(announce, cb)
{
    var parsed = url.parse(announce)
    var host = parsed.hostname
    if (parsed.protocol !== 'udp:' || !host || net.isIP(host)) return cb(announce)

    var cached = hosts[host]
    if (cached && cached.expires > Date.now()) return cb(cached.ip ? announce.replace(host, cached.ip) : null)

    dns.resolve4(host, function(err, ips) {
        var ip = !err && ips && ips.length ? ips[0] : null
        if (err && err.code !== 'ENOTFOUND' && err.code !== 'ENODATA') ip = host
        hosts[host] = { ip: ip, expires: Date.now() + (ip ? 10 * 60 * 1000 : 60 * 1000) }
        cb(ip ? announce.replace(host, ip) : null)
    })
}

function Tracker(url, opts, infoHash)
{
    var self = this;
    EventEmitter.call(this);
    
    // TODO
    var peerId = new Buffer('01234567890123456789')
    var port = 6881
    var client, closed, paused, resolving, inFlight, hasSucceeded, timer
    var failures = 0
    var intervalMs = DEFAULT_INTERVAL
    var nextAnnounceAt = 0

    function clearTimer() {
        if (timer) { clearTimeout(timer); timer = null }
    }

    function scheduleNext() {
        clearTimer()
        if (closed || paused || resolving || inFlight) return
        timer = setTimeout(function() {
            timer = null
            maybeAnnounce()
        }, Math.max(0, nextAnnounceAt - Date.now()))
        if (timer.unref) timer.unref()
    }

    function onBackoff() {
        failures++
        nextAnnounceAt = Date.now() + Math.min(BACKOFF_BASE * Math.pow(2, failures - 1), BACKOFF_MAX)
        scheduleNext()
    }

    function onUpdate(data) {
        if (closed) return
        inFlight = false
        hasSucceeded = true
        failures = 0
        if (data && typeof data.interval === 'number' && data.interval > 0) {
            intervalMs = clampInterval(data.interval * 1000)
        }
        nextAnnounceAt = Date.now() + intervalMs
        scheduleNext()
    }

    function onWarning() {
        if (closed || !inFlight) return
        inFlight = false
        onBackoff()
    }

    function maybeAnnounce() {
        if (closed || paused || resolving || inFlight) return
        if (Date.now() < nextAnnounceAt) {
            if (!timer) scheduleNext()
            return
        }

        resolving = true
        resolveAnnounce(url, function(announce) {
            resolving = false
            if (closed || paused) return
            if (!announce) return onBackoff()

            if (!client) {
                client = new trackerCli(peerId, port, { infoHash: infoHash, announce: [announce] })
                if (Array.isArray(client._trackers)) {
                    if (!client._trackers.length) {
                        client.on('warning', function() {})
                        client.destroy()
                        client = null
                        closed = true
                        return
                    }
                    // Take over interval scheduling so Tracker honors pause() and backoff
                    client._trackers.forEach(function(t) {
                        t.setInterval = function(ms) {
                            if (ms != null && ms > 0) intervalMs = clampInterval(ms)
                        }
                    })
                }
                client.on('peer', function(addr) { if (!closed) self.emit('peer', addr) })
                client.on('update', onUpdate)
                client.on('warning', onWarning)
                client.on('error', onWarning)
            }

            inFlight = true
            self.numRequests = (self.numRequests || 0) + 1
            if (!hasSucceeded) client.start()
            else client.update()
        })
    }

    this.run = function() {
        if (closed) return
        paused = false
        maybeAnnounce()
    };

    this.pause = function() {
        paused = true
        clearTimer()
    };

    this.close = function() {
        closed = true
        paused = true
        inFlight = false
        clearTimer()
        if (client) client.destroy()
    };
};
Tracker.prototype.__proto__ = EventEmitter.prototype;
module.exports = Tracker;
// When does the search start again? A fake swarm, a fake clock and sources that only count
var assert = require('assert')
var EventEmitter = require('events').EventEmitter
var fs = require('fs')
var path = require('path')
var vm = require('vm')

function setup() {
    var tick, sources = []
    function Source() { EventEmitter.call(this); sources.push(this); this.runs = 0; this.restarts = 0 }
    Source.prototype = Object.create(EventEmitter.prototype)
    Source.prototype.run = function() { this.runs++ }
    Source.prototype.restart = function() { this.restarts++ }
    Source.prototype.pause = function() {}
    var mod = { exports: {} }
    vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../index.js'), 'utf8'), {
        module: mod, Date: Date, clearInterval: function() {},
        setInterval: function(fn, ms) { assert.equal(ms, 30000); tick = fn },
        require: function(n) { return n[0] === '.' ? Source : require(n) }
    })
    var swarm = new EventEmitter()
    swarm.queued = 0; swarm.paused = false; swarm.wires = []
    var search = new mod.exports(['dht:x', 'tracker:y'], swarm, { min: 40, max: 150 })
    return { swarm: swarm, search: search, source: sources[0], tracker: sources[1], tick: function() { tick() } }
}

function test(name, fn) { fn(setup()); console.log('ok - ' + name) }

test('starts again when the queue ran empty without any swarm event', function(t) {
    t.swarm.queued = 200; t.swarm.wires = [1]; t.swarm.emit('wire')
    assert.equal(t.search.isRunning(), false)
    t.swarm.queued = 0 // they all failed to connect
    t.tick()
    assert.equal(t.search.isRunning(), true)
})

test('stays off while the queue is full or the swarm is paused', function(t) {
    t.swarm.queued = 200; t.swarm.emit('wire')
    t.tick()
    assert.equal(t.search.isRunning(), false)
    t.swarm.queued = 0; t.swarm.paused = true
    t.tick()
    assert.equal(t.search.isRunning(), false)
})

test('restarts the intervals once after losing everything', function(t) {
    t.tick()
    assert.equal(t.source.restarts, 0, 'never had a peer')
    t.swarm.wires = [1]; t.swarm.emit('wire'); t.tick()
    assert.equal(t.source.restarts, 0, 'has a peer')
    t.swarm.wires = []; t.tick(); t.tick(); t.tick()
    assert.equal(t.source.restarts, 1)
    t.swarm.wires = [1]; t.swarm.emit('wire'); t.swarm.wires = []; t.tick()
    assert.equal(t.source.restarts, 2)
})

test('trackers start over when the DHT answers again, unless there are peers', function(t) {
    var runs = t.tracker.runs
    t.source.emit('online')
    assert.equal(t.tracker.restarts, 1)
    assert.equal(t.tracker.runs, runs + 1)
    assert.equal(t.source.restarts, 0)
    t.swarm.wires = [1]
    t.source.emit('online')
    assert.equal(t.tracker.restarts, 1)
})

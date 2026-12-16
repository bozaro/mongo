/**
 * Regression test for SERVER-120334: a chunk migration's critical section is held for a very long
 * time (~15 minutes in the reported incident) when the config server PRIMARY loses network
 * connectivity (a blackhole, i.e. packets are silently dropped rather than refused) while the donor
 * is committing the migration, even though the config replica set quickly elects a new primary.
 *
 * The donor commits the chunk metadata to the config server via
 * Shard::runCommandWithFixedRetryAttempts with an effectively infinite maxTimeMS
 * (Milliseconds::max()). When the config primary is blackholed, the in-flight commit hangs on the
 * stale TCP connection. After the config replica set fails over, the donor should retry the commit
 * against the new primary and release the critical section, but instead it keeps waiting on the old
 * connection until it finally errors out (OS TCP timeout, ~15 minutes, in the incident). While the
 * critical section is held, every client operation on the migrating chunk blocks.
 *
 * This test blackholes the config primary from the donor while the migration is committing, fails
 * over the config replica set, and then asserts that the migration recovers (client writes to the
 * migrating chunk succeed again) within a bounded time. On the buggy code the donor stays stuck on
 * the blackholed connection, the critical section is never released, and this assertion fails.
 *
 * @tags: [
 *   temp_disabled_embedded_router_mongo_bridge,
 * ]
 */

import {configureFailPoint} from "jstests/libs/fail_point_util.js";
import {funWithArgs} from "jstests/libs/parallel_shell_helpers.js";
import {ShardingTest} from "jstests/libs/shardingtest.js";

// The blackholed config primary cannot be reached for the post-test consistency checks.
TestData.skipCheckingIndexesConsistentAcrossCluster = true;
TestData.skipCheckingUUIDsConsistentAcrossCluster = true;
TestData.skipCheckOrphans = true;
TestData.skipCheckShardFilteringMetadata = true;
TestData.skipCheckMetadataConsistency = true;
TestData.skipCheckRoutingTableConsistency = true;

const dbName = "server120334";
const collName = "coll";
const ns = dbName + "." + collName;

const st = new ShardingTest({
    shards: 2,
    mongos: 1,
    useBridge: true,
    config: 3,
    other: {enableBalancer: false},
});

assert.commandWorked(
    st.s.adminCommand({enableSharding: dbName, primaryShard: st.shard0.shardName}));
assert.commandWorked(st.s.adminCommand({shardCollection: ns, key: {_id: 1}}));
assert.commandWorked(st.s.getDB(dbName).getCollection(collName).insert({_id: 0}));
st.configRS.awaitReplication();

const configPrimary = st.configRS.getPrimary();
const donorPrimary = st.rs0.getPrimary();

// Pause the migration right before it commits the chunk metadata to the config server. The
// migration is already in the critical section at this point (step5 follows enterCriticalSection
// and commitChunkOnRecipient).
const step5 = configureFailPoint(st.shard0, "moveChunkHangAtStep5");

const awaitMoveChunk = startParallelShell(funWithArgs(function(ns, toShard) {
    // On the buggy code this migration hangs and is interrupted during teardown, so do not assert
    // that it completes successfully here.
    db.adminCommand({moveChunk: ns, find: {_id: 0}, to: toShard});
}, ns, st.shard1.shardName), st.s.port);

step5.wait();

// Blackhole the donor -> config primary direction so the in-flight commit is silently dropped and
// never gets a response. Only this direction is blackholed so that the config replica set itself
// can still communicate and fail over.
jsTest.log("Blackholing the config primary from the donor (silent packet drop)");
configPrimary.discardMessagesFrom(donorPrimary, 1.0);

// Let the migration proceed: it enters the commit phase and sends the commit to the blackholed
// config primary, where the in-flight request hangs.
step5.off();

// Confirm the donor is in the commit critical section: a write to the migrating chunk must block
// and time out. This also guarantees the commit is in flight to the blackholed config primary.
jsTest.log("Verifying the critical section blocks writes to the migrating chunk");
assert.commandFailedWithCode(
    st.s.getDB(dbName).runCommand(
        {insert: collName, documents: [{_id: 1}], maxTimeMS: 3000}),
    [ErrorCodes.MaxTimeMSExpired, ErrorCodes.ExceededTimeLimit]);

// Fail over the config replica set. The blackhole is only between the donor and the config
// primary, so the remaining config nodes can still elect a new primary.
jsTest.log("Stepping down the config primary to trigger a failover");
assert.commandWorked(
    configPrimary.adminCommand({replSetStepDown: 60, secondaryCatchUpPeriodSecs: 10}));
const newConfigPrimary = st.configRS.waitForPrimary();
assert.neq(configPrimary.host, newConfigPrimary.host, "expected a new config primary to be elected");
jsTest.log("New config primary elected: " + newConfigPrimary.host);

// The regression assertion: with a healthy new config primary, the donor should retry the commit
// against it and release the critical section, so writes to the migrating chunk succeed again
// within a bounded time. On the buggy code the donor keeps waiting on the blackholed connection to
// the old primary, the critical section is never released, and this times out (SERVER-120334).
jsTest.log("Verifying the migration recovers after the config failover");
assert.soon(
    () => {
        const res = st.s.getDB(dbName).runCommand(
            {insert: collName, documents: [{_id: 2}], maxTimeMS: 2000});
        return res.ok === 1;
    },
    "migration critical section should be released after the config failover (SERVER-120334)",
    60 * 1000);

// Cleanup: restore connectivity and tear down the cluster.
jsTest.log("Restoring connectivity before teardown");
configPrimary.discardMessagesFrom(donorPrimary, 0.0);

st.stop();
awaitMoveChunk();

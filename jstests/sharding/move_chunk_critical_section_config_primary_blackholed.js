/**
 * Regression test for SERVER-120334: a chunk migration's critical section is held for a very long
 * time (~15 minutes in the reported incident) when the config server PRIMARY loses network
 * connectivity (a blackhole, i.e. packets are silently dropped rather than refused) while the donor
 * is committing the migration, even though the config replica set quickly elects a new primary.
 *
 * The legacy donor commit can wait indefinitely for an in-flight reply from the old config primary.
 * Verify that the migration commits and writes resume after an election while the old primary is
 * still unreachable from the donor.
 *
 * The test enables two liveness mechanisms on egress connections:
 *  - egressCommandHeartbeatIntervalMS: while the commit is in flight, the donor periodically
 *    probes the target with 'hello' on a separate connection. mongobridge silently discards
 *    the donor's messages (TCP stays healthy), so only an application-level probe can detect
 *    the blackhole; a failed probe cancels the commit with a retryable network error and the
 *    donor retargets it to the newly elected primary.
 *  - egressSocketUserTimeoutMillis: TCP-level heartbeats that additionally bound how long
 *    transmitted data may go unacknowledged, covering real network-level blackholes.
 *
 * @tags: [
 *   config_shard_incompatible,
 *   multiversion_incompatible,
 *   requires_mongobridge,
 *   temp_disabled_embedded_router_mongo_bridge,
 * ]
 */

import {configureFailPoint} from "jstests/libs/fail_point_util.js";
import {funWithArgs} from "jstests/libs/parallel_shell_helpers.js";
import {ShardingTest} from "jstests/libs/shardingtest.js";

// The failing path can reach teardown before the migration has finished.
TestData.skipCheckingIndexesConsistentAcrossCluster = true;
TestData.skipCheckingUUIDsConsistentAcrossCluster = true;
TestData.skipCheckOrphans = true;
TestData.skipCheckShardFilteringMetadata = true;
TestData.skipCheckMetadataConsistency = true;
TestData.skipCheckRoutingTableConsistency = true;

const dbName = "server120334";
const collName = "coll";
const ns = dbName + "." + collName;

// Use the migration path that commits the metadata from the donor.
const legacyMigrationParams = {
    featureFlagAuthoritativeShardsCRUD: false,
    featureFlagAuthoritativeShardsDDL: false,
};

// Liveness probes for egress connections. The application-level heartbeat is the knob that
// matters for this test: mongobridge reads (and TCP-acknowledges) the donor's messages before
// discarding them, so the kernel sees a healthy connection and only a 'hello' probe on a
// separate connection can detect that replies will never arrive. A failed probe cancels the
// in-flight commit with a retryable error; the retry budget must span the ~10s election.
const socketHeartbeatParams = {
    egressCommandHeartbeatIntervalMS: 2000,
    defaultClientMaxRetryAttempts: 10,
    egressSocketKeepAliveIdleSecs: 5,
    egressSocketKeepAliveIntervalSecs: 1,
    egressSocketKeepAliveCount: 3,
    egressSocketUserTimeoutMillis: 5000,
};

const st = new ShardingTest({
    shards: 2,
    mongos: 1,
    useBridge: true,
    config: 3,
    other: {
        enableBalancer: false,
        rsOptions: {setParameter: {...legacyMigrationParams, ...socketHeartbeatParams}},
        configOptions: {setParameter: {...legacyMigrationParams, ...socketHeartbeatParams}},
        mongosOptions: {setParameter: {...legacyMigrationParams, ...socketHeartbeatParams}},
    },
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
    assert.commandWorked(db.adminCommand({moveChunk: ns, find: {_id: 0}, to: toShard}));
}, ns, st.shard1.shardName), st.s.port);

step5.wait();

// Blackhole the donor -> config primary direction so the in-flight commit is silently dropped and
// never gets a response. Only this direction is blackholed so that the config replica set itself
// can still communicate and fail over.
jsTest.log("Blackholing the config primary from the donor (silent packet drop)");
configPrimary.discardMessagesFrom(donorPrimary, 1.0);

try {
    // Let the migration proceed: it enters the commit phase and sends the commit to the blackholed
    // config primary, where the in-flight request hangs.
    step5.off();

    // Confirm the migration is blocking writes before initiating the election.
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
    assert.neq(
        configPrimary.host,
        newConfigPrimary.host,
        "expected a new config primary to be elected",
    );
    jsTest.log("New config primary elected: " + newConfigPrimary.host);

    jsTest.log("Verifying the migration recovers after the config failover");
    assert.soon(
        () => {
            const res = st.s.getDB(dbName).runCommand({
                update: collName,
                updates: [{q: {_id: 2}, u: {$set: {wroteAfterFailover: true}}, upsert: true}],
                maxTimeMS: 2000,
            });
            return res.ok === 1 && res.n === 1;
        },
        "migration critical section should be released after the config failover (SERVER-120334)",
        60 * 1000,
    );

    awaitMoveChunk();
    const configDb = newConfigPrimary.getDB("config");
    const {uuid} = configDb.collections.findOne({_id: ns});
    assert.eq(st.shard1.shardName, configDb.chunks.findOne({uuid}).shard);
} finally {
    configPrimary.discardMessagesFrom(donorPrimary, 0.0);
    st.stop();
}

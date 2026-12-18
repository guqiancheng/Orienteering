package com.orienteering.app;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertSame;

import java.io.IOException;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.List;
import org.junit.Test;

public class TrackRecorderStopSequenceTest {
    @Test
    public void runsEverySafeStopActionInOrderThenNotifiesCallback() {
        final List<String> calls = new ArrayList<>();
        final Exception[] reported = new Exception[1];

        TrackRecorderStopSequence.run(
            new TrackRecorderStopSequence.Resources() {
                @Override
                public void unregisterLocationListener() {
                    calls.add("unregister");
                }

                @Override
                public void flushWriter() {
                    calls.add("flush");
                }

                @Override
                public void closeWriter() {
                    calls.add("close");
                }

                @Override
                public void persistStopReason() {
                    calls.add("persist");
                }

                @Override
                public void removeForegroundNotification() {
                    calls.add("remove");
                }
            },
            error -> {
                calls.add("callback");
                reported[0] = error;
            }
        );

        assertEquals(
            Arrays.asList("unregister", "flush", "close", "persist", "remove", "callback"),
            calls
        );
        assertNull(reported[0]);
    }

    @Test
    public void continuesCleanupAfterFailureAndReportsTheFirstErrorLast() {
        final List<String> calls = new ArrayList<>();
        final IOException unregisterFailure = new IOException("unregister failed");
        final IOException persistFailure = new IOException("persist failed");
        final Exception[] reported = new Exception[1];

        TrackRecorderStopSequence.run(
            new TrackRecorderStopSequence.Resources() {
                @Override
                public void unregisterLocationListener() throws Exception {
                    calls.add("unregister");
                    throw unregisterFailure;
                }

                @Override
                public void flushWriter() throws Exception {
                    calls.add("flush");
                    throw new IOException("flush failed");
                }

                @Override
                public void closeWriter() {
                    calls.add("close");
                }

                @Override
                public void persistStopReason() throws Exception {
                    calls.add("persist");
                    throw persistFailure;
                }

                @Override
                public void removeForegroundNotification() {
                    calls.add("remove");
                }
            },
            error -> {
                calls.add("callback");
                reported[0] = error;
            }
        );

        assertEquals(
            Arrays.asList("unregister", "flush", "close", "persist", "remove", "callback"),
            calls
        );
        assertSame(unregisterFailure, reported[0]);
    }
}

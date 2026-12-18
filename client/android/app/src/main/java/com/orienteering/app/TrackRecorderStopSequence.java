package com.orienteering.app;

/**
 * Runs the safe-stop actions in a fixed order. Every action is attempted even
 * if an earlier one fails; the callback is invoked only after all five actions
 * have run, and reports the first failure (if any).
 */
final class TrackRecorderStopSequence {
    interface Resources {
        void unregisterLocationListener() throws Exception;
        void flushWriter() throws Exception;
        void closeWriter() throws Exception;
        void persistStopReason() throws Exception;
        void removeForegroundNotification() throws Exception;
    }

    interface Callback {
        void onComplete(Exception firstError);
    }

    private TrackRecorderStopSequence() {}

    static void run(Resources resources, Callback callback) {
        Exception firstError = null;
        try {
            resources.unregisterLocationListener();
        } catch (Exception error) {
            firstError = error;
        }
        try {
            resources.flushWriter();
        } catch (Exception error) {
            if (firstError == null) {
                firstError = error;
            }
        }
        try {
            resources.closeWriter();
        } catch (Exception error) {
            if (firstError == null) {
                firstError = error;
            }
        }
        try {
            resources.persistStopReason();
        } catch (Exception error) {
            if (firstError == null) {
                firstError = error;
            }
        }
        try {
            resources.removeForegroundNotification();
        } catch (Exception error) {
            if (firstError == null) {
                firstError = error;
            }
        }
        callback.onComplete(firstError);
    }
}

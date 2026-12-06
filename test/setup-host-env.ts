/**
 * The shell that runs the suite may itself be a pi or PiG session, and each
 * host exports its name in `AI_AGENT` to the processes it starts. A test that
 * does not choose a host must see the same environment on every machine, so
 * the marker is removed before any test file loads.
 */
delete process.env.AI_AGENT;

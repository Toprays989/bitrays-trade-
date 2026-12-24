import http from "node:http";
const release = process.argv[2];
const request = http.request({ socketPath: "/tmp/nexus-web-release.sock", method: release ? "POST" : "GET", path: release ? "/" + release : "/status" }, res => {
  res.pipe(process.stdout);
  if (res.statusCode !== 200) process.exitCode = 1;
});
request.on("error", err => { console.error(err.message); process.exitCode = 1; });
request.end();

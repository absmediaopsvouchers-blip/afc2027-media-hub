import { defineRailway, github, project, service } from "railway/iac";
// Railway infrastructure-as-code for the Media Hub's `web` service, migrated
// from railway.json (Config as Code, retired 2026-12-01).
//
// This repository manages only its own resources in the environment. Other
// repositories export their own partial name.
// See https://docs.railway.com/infrastructure-as-code#multi-repo-projects
//
// Variables stay unmanaged: secrets live only in Railway, never in this file.
//
// What railway.json said and where it went:
//   builder DOCKERFILE        → Railway builds the root Dockerfile on its own
//                               (setting it here never sticks and re-plans forever)
//   healthcheck /healthz, 100 → below
//   restart ON_FAILURE, 10    → Railway's default restart policy, so nothing to set
//
// Preview with `railway config plan`, then `railway config apply`. Every apply
// redeploys `main`. On Windows with the npm-installed CLI, run them from
// PowerShell with $env:_ set to the CLI's railway.exe; otherwise the SDK's
// version check cannot start the CLI.
export const partial = "web";
export default defineRailway(() => {
  const web = service("web", {
    source: github("absmediaopsvouchers-blip/afc2027-media-hub", { branch: "main", checkSuites: false }),
    build: { buildEnvironment: "V3" },
    start: "node server.js",
    healthcheck: "/healthz",
    healthcheckTimeout: 100,
    replicas: { "sfo": 1 },
  });

  return project("Media Hub and Ops Project", {
    variables: { managed: false },
    resources: [web],
  });
});

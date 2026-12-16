import { defineRailway, project, service } from "railway/iac";

export const partial = "web";

export default defineRailway(() => {
  const web = service("web", {
    regions: { "asia-southeast1-eqsg3a": 1 },
    build: "npm run build",
    start: "npm start -- --hostname 0.0.0.0 --port $PORT",
    healthcheck: "/api/health",
    healthcheckTimeout: 120,
    preDeploy: "npm run migrate:deploy",
  });
  return project("Doctor-CRM", { resources: [web] });
});

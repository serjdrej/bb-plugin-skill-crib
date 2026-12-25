import { definePluginApp, experimental_lazy } from "@get-bb/plugin-sdk/app";
import { THREAD_SKILLS_TAB } from "./ui/tab-ref.js";
import "./app.css";

const SkillCribPage = experimental_lazy(() => import("./ui/SkillCribPage.js"));
const ThreadInfoSection = experimental_lazy(() => import("./ui/ThreadInfoSection.js"));
const ThreadSkillsTab = experimental_lazy(() => import("./ui/ThreadSkillsTab.js"));

export default definePluginApp((app) => {
  app.slots.navPanel({
    id: "skills",
    path: "skills",
    title: "Skill Crib",
    icon: "skill-crib/mark",
    component: SkillCribPage,
  });

  app.slots.experimental_threadInfoSection({
    id: "skill-crib-thread",
    group: "4_skills",
    order: 10,
    component: ThreadInfoSection,
  });

  app.slots.experimental_tab({
    ...THREAD_SKILLS_TAB,
    title: "Skills",
    tooltip: "Browse thread skills & insert @skill mentions",
    icon: "skill-crib/mark",
    layout: "flush",
    component: ThreadSkillsTab,
  });

  app.commands.register({
    id: "open-thread-skills",
    title: "Skill Crib: Toggle thread skills",
    isAvailable: ({ threadId }) => threadId !== null,
    run: ({ panel }) => {
      panel.toggleTab({ tab: THREAD_SKILLS_TAB });
    },
  });
});

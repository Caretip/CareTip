import { Link } from "react-router";
import { useTranslation } from "react-i18next";
import { ArrowRight } from "lucide-react";
import { cn } from "@/lib/utils";

type AuthCrossLaneLinkProps = {
  lane: "business" | "employee";
  isLogin: boolean;
  className?: string;
};

/**
 * Employees and owners/managers often land on each other's sign-in page. One quiet link sends them to
 * the right one. Sign-up: only the business form points employees to joining their team (the employee
 * invite sign-up already explains itself).
 */
export function AuthCrossLaneLink({ lane, isLogin, className }: AuthCrossLaneLinkProps) {
  const { t } = useTranslation();

  let prompt: string;
  let action: string;
  let to: string;
  if (isLogin && lane === "business") {
    prompt = t("auth.page.crossLaneEmployeePrompt");
    action = t("auth.page.crossLaneEmployeeAction");
    to = "/employee/login";
  } else if (isLogin) {
    prompt = t("auth.page.crossLaneManagerPrompt");
    action = t("auth.page.crossLaneManagerAction");
    to = "/login";
  } else if (lane === "business") {
    prompt = t("auth.page.crossLaneJoinPrompt");
    action = t("auth.page.crossLaneJoinAction");
    to = "/join";
  } else {
    return null;
  }

  return (
    <p className={cn("caretip-auth-cross-lane", className)}>
      <span>{prompt}</span>{" "}
      <Link to={to} replace className="caretip-auth-cross-lane__link">
        {action}
        <ArrowRight className="caretip-auth-cross-lane__icon" aria-hidden />
      </Link>
    </p>
  );
}

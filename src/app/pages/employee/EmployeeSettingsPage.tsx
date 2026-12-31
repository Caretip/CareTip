import { useEffect, useRef, useState, type ReactNode } from "react";
import { Link, useNavigate, Navigate, useSearchParams } from "react-router";
import {
  Bell,
  Camera,
  Check,
  Download,
  Eye,
  EyeOff,
  KeyRound,
  Loader2,
  Palette,
  ShieldCheck,
  Trash2,
  UserRound,
  type LucideIcon,
} from "lucide-react";
import { toast } from "sonner";
import { useTranslation } from "react-i18next";
import { useRequireAuth } from "../../hooks/useRequireAuth";
import {
  getEmployeeProfile,
  patchEmployeeProfile,
  uploadEmployeeAvatar,
  changePasswordAPI,
  downloadMyDataExport,
  deleteMyEmployeeAccount,
} from "../../lib/api";
import { validateImageFileForUpload } from "../../lib/imageClientUpload";
import { resolveMediaUrl } from "../../lib/mediaUrl";
import {
  getPasswordChecklist,
  isPasswordStrong,
  getPasswordStrength,
} from "../../lib/passwordValidation";
import { toUserFriendlyMessage } from "../../lib/errorMessages";
import { logClientError } from "../../lib/clientLog";
import { getFcmDiagnostics, registerFcmDeviceToken, unregisterFcmDeviceToken } from "../../lib/fcmPush";
import { ThemeAppearanceControl } from "@/app/components/theme/ThemeAppearanceControl";
import { LinkedOAuthAccountsSection } from "@/app/components/business/settings/LinkedOAuthAccountsSection";
import { changeAppLanguage, type AppLanguage } from "@/i18n/i18n";
import { EmployeeSettingsFormSkeleton } from "../../components/dashboard/DashboardSectionLoading";
import { Input } from "../../components/ui/input";
import { Label } from "../../components/ui/label";
import { Switch } from "../../components/ui/switch";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "../../components/ui/select";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from "../../components/ui/alert-dialog";
import { Button } from "../../components/ui/button";
import { EmployeeProfilePhoto } from "../../components/ui/profile-avatar";
import { EmployeePageHeader } from "../../components/employee/EmployeePageHeader";
import { employeeUi } from "../../components/employee/employeeDashboardUi";
import { cn } from "@/lib/utils";
import {
  readEmployeeSettingsSnapshot,
  writeEmployeeSettingsSnapshot,
  writeEmployeeAssignmentSnapshot,
  type EmployeeSettingsSnapshot,
} from "../../lib/employeePageSessionCache";
import { invalidateEmployeeGoalClientCaches } from "../../lib/employeeGoalClientSync";

type EmployeeSettingsCache = EmployeeSettingsSnapshot;

type SectionId = "profile" | "notifications" | "preferences" | "security" | "privacy";

const sectionDomId = (id: SectionId) => `employee-settings-${id}`;

function SettingsPanel({
  id,
  icon: Icon,
  title,
  lead,
  children,
  footer,
  tone,
  busy,
}: {
  id: SectionId;
  icon: LucideIcon;
  title: string;
  lead?: string;
  children: ReactNode;
  footer?: ReactNode;
  tone?: "default" | "danger";
  busy?: boolean;
}) {
  const headingId = `${sectionDomId(id)}-title`;
  return (
    <section
      id={sectionDomId(id)}
      aria-labelledby={headingId}
      aria-busy={busy || undefined}
      className={cn("ct-es-panel", tone === "danger" && "ct-es-panel--danger")}
    >
      <header className="ct-es-panel__head">
        <span className="ct-es-panel__icon" aria-hidden>
          <Icon className="h-[1.125rem] w-[1.125rem]" />
        </span>
        <div className="min-w-0">
          <h2 id={headingId} className="ct-es-panel__title">
            {title}
          </h2>
          {lead ? <p className="ct-es-panel__lead">{lead}</p> : null}
        </div>
      </header>
      <div className="ct-es-panel__body">{children}</div>
      {footer ? <div className="ct-es-panel__footer">{footer}</div> : null}
    </section>
  );
}

function SettingsRow({
  title,
  description,
  htmlFor,
  control,
  tone,
}: {
  title: string;
  description?: string;
  htmlFor?: string;
  control: ReactNode;
  tone?: "danger";
}) {
  return (
    <div className={cn("ct-es-row", tone === "danger" && "ct-es-row--danger")}>
      <div className="ct-es-row__text">
        {htmlFor ? (
          <Label htmlFor={htmlFor} className="ct-es-row__title">
            {title}
          </Label>
        ) : (
          <p className="ct-es-row__title">{title}</p>
        )}
        {description ? <p className="ct-es-row__desc">{description}</p> : null}
      </div>
      <div className="ct-es-row__control">{control}</div>
    </div>
  );
}

function PasswordField({
  id,
  label,
  value,
  onChange,
  autoComplete,
  toggleLabel,
}: {
  id: string;
  label: string;
  value: string;
  onChange: (next: string) => void;
  autoComplete: string;
  toggleLabel: string;
}) {
  const [visible, setVisible] = useState(false);
  return (
    <div className="ct-es-field">
      <Label htmlFor={id}>{label}</Label>
      <div className="relative">
        <Input
          id={id}
          type={visible ? "text" : "password"}
          value={value}
          autoComplete={autoComplete}
          onChange={(e) => onChange(e.target.value)}
          className="pr-11"
        />
        <button
          type="button"
          className="ct-es-field__reveal"
          onClick={() => setVisible((v) => !v)}
          aria-label={toggleLabel}
          aria-pressed={visible}
        >
          {visible ? <EyeOff className="h-4 w-4" aria-hidden /> : <Eye className="h-4 w-4" aria-hidden />}
        </button>
      </div>
    </div>
  );
}

export function EmployeeSettingsPage() {
  const { t, i18n } = useTranslation();
  const { user, logout, updateUser } = useRequireAuth();
  const navigate = useNavigate();
  const [searchParams] = useSearchParams();
  const payoutConnect = searchParams.get("payoutConnect");
  const [boot] = useState(() => readEmployeeSettingsSnapshot(user?.id));
  const [loading, setLoading] = useState(() => !boot);
  const [saving, setSaving] = useState(false);
  const [name, setName] = useState(() => boot?.name ?? "");
  const [bio, setBio] = useState(() => boot?.bio ?? "");
  const [businessName, setBusinessName] = useState<string>(() => boot?.businessName ?? "");
  const [monthlyGoal, setMonthlyGoal] = useState(() => boot?.monthlyGoal ?? "");
  /** Last values the server confirmed — drives the unsaved-changes state of the profile form. */
  const [savedProfile, setSavedProfile] = useState(() => ({
    name: boot?.name ?? "",
    bio: boot?.bio ?? "",
    monthlyGoal: boot?.monthlyGoal ?? "",
  }));
  const [pushNotif, setPushNotif] = useState(() => boot?.pushNotif ?? true);
  const [tipInApp, setTipInApp] = useState(() => boot?.tipInApp ?? true);
  const [tipPush, setTipPush] = useState(() => boot?.tipPush ?? true);
  const [tipEmail, setTipEmail] = useState(() => boot?.tipEmail ?? false);
  const [notifSaving, setNotifSaving] = useState(false);
  const [passwordOpen, setPasswordOpen] = useState(false);
  const [passwordSaving, setPasswordSaving] = useState(false);
  const [currentPw, setCurrentPw] = useState("");
  const [newPw, setNewPw] = useState("");
  const [uploading, setUploading] = useState(false);
  const photoInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!user || user.role !== "employee") return;
    let cancelled = false;
    const cached = readEmployeeSettingsSnapshot(user.id);
    if (cached) {
      setName(cached.name);
      setBio(cached.bio);
      setBusinessName(cached.businessName);
      setMonthlyGoal(cached.monthlyGoal);
      setSavedProfile({ name: cached.name, bio: cached.bio, monthlyGoal: cached.monthlyGoal });
      setPushNotif(cached.pushNotif);
      setTipInApp(cached.tipInApp ?? true);
      setTipPush(cached.tipPush ?? true);
      setTipEmail(cached.tipEmail ?? false);
      setLoading(false);
    } else {
      setLoading(true);
    }
    (async () => {
      try {
        const p = await getEmployeeProfile();
        if (cancelled) return;
        const snapshot: EmployeeSettingsCache = {
          name: p.name,
          bio: p.bio ?? "",
          businessName: p.businessName ?? "",
          monthlyGoal: p.monthlyGoal != null ? String(p.monthlyGoal) : "",
          emailNotif: p.emailNotifications,
          pushNotif: p.pushNotifications,
          tipInApp: p.tipInAppNotifications ?? true,
          tipPush: p.tipPushNotifications ?? true,
          tipEmail: p.tipEmailNotifications ?? false,
        };
        setName(snapshot.name);
        setBio(snapshot.bio);
        setBusinessName(snapshot.businessName);
        setMonthlyGoal(snapshot.monthlyGoal);
        setSavedProfile({ name: snapshot.name, bio: snapshot.bio, monthlyGoal: snapshot.monthlyGoal });
        setPushNotif(snapshot.pushNotif);
        setTipInApp(snapshot.tipInApp);
        setTipPush(snapshot.tipPush);
        setTipEmail(snapshot.tipEmail);
        writeEmployeeSettingsSnapshot(user.id, snapshot);
        writeEmployeeAssignmentSnapshot(user.id, p.assignment);
        updateUser({ avatar: p.avatar ?? undefined, name: p.name });
      } catch (err) {
        logClientError("EmployeeSettingsPage", err);
        if (!cached) toast.error(t("employee.settings.toastLoadError"));
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- full `user` would loop after updateUser
  }, [user?.role, user?.id, updateUser, t]);

  const profileDirty =
    name !== savedProfile.name || bio !== savedProfile.bio || monthlyGoal !== savedProfile.monthlyGoal;
  const nameMissing = name.trim() === "";

  const handleSaveProfile = async () => {
    setSaving(true);
    try {
      const mg = monthlyGoal.trim() === "" ? null : Number(monthlyGoal);
      if (monthlyGoal.trim() !== "" && (Number.isNaN(mg) || mg! < 0)) {
        toast.error(t("employee.settings.toastMonthlyGoalInvalid"));
        setSaving(false);
        return;
      }
      const updated = await patchEmployeeProfile({
        name: name.trim(),
        bio: bio.trim() || null,
        monthlyGoal: mg,
      });
      invalidateEmployeeGoalClientCaches();
      updateUser({ name: updated.name, avatar: updated.avatar ?? undefined });
      const next = {
        name: updated.name ?? name.trim(),
        bio: updated.bio ?? "",
        monthlyGoal: updated.monthlyGoal != null ? String(updated.monthlyGoal) : "",
      };
      setName(next.name);
      setBio(next.bio);
      setMonthlyGoal(next.monthlyGoal);
      setSavedProfile(next);
      if (user?.id) {
        const cached = readEmployeeSettingsSnapshot(user.id);
        if (cached) writeEmployeeSettingsSnapshot(user.id, { ...cached, ...next });
      }
      toast.success(t("employee.settings.toastProfileSaved"));
    } catch (e) {
      logClientError("EmployeeSettingsPage", e);
      toast.error(toUserFriendlyMessage(e, { audience: "employee" }));
    } finally {
      setSaving(false);
    }
  };

  const discardProfile = () => {
    setName(savedProfile.name);
    setBio(savedProfile.bio);
    setMonthlyGoal(savedProfile.monthlyGoal);
  };

  const rememberNotifSnapshot = (next: EmployeeSettingsCache) => {
    if (!user?.id) return;
    writeEmployeeSettingsSnapshot(user.id, next);
  };

  const persistNotification = async (
    patch: {
      tipInAppNotifications?: boolean;
      tipPushNotifications?: boolean;
      tipEmailNotifications?: boolean;
      pushNotifications?: boolean;
    },
    apply: (next: boolean) => void,
    previous: boolean,
    next: boolean,
  ) => {
    apply(next);
    setNotifSaving(true);
    try {
      const updated = await patchEmployeeProfile(patch);
      const snapshot: EmployeeSettingsCache = {
        name: savedProfile.name,
        bio: savedProfile.bio,
        businessName,
        monthlyGoal: savedProfile.monthlyGoal,
        emailNotif: updated.emailNotifications,
        pushNotif: updated.pushNotifications,
        tipInApp: updated.tipInAppNotifications,
        tipPush: updated.tipPushNotifications,
        tipEmail: updated.tipEmailNotifications,
      };
      setPushNotif(snapshot.pushNotif);
      setTipInApp(snapshot.tipInApp);
      setTipPush(snapshot.tipPush);
      setTipEmail(snapshot.tipEmail);
      rememberNotifSnapshot(snapshot);
      toast.success(t("employee.settings.toastNotifSaved"));
      const wantsDevicePush = snapshot.tipPush || snapshot.pushNotif;
      const turnedPushOn =
        patch.tipPushNotifications === true || patch.pushNotifications === true;
      if (turnedPushOn) {
        const before = await getFcmDiagnostics();
        if (!before.supported) {
          toast.message(t("employee.settings.pushUnsupported"));
        } else {
          const registered = await registerFcmDeviceToken({ requestPermission: true, dedupe: false });
          if (!registered) {
            const after = await getFcmDiagnostics();
            toast.message(
              after.permission === "denied"
                ? t("employee.settings.pushPermissionDenied")
                : t("employee.settings.pushRegisterFailed"),
            );
          }
        }
      } else if (!wantsDevicePush) {
        await unregisterFcmDeviceToken();
      }
    } catch (err) {
      apply(previous);
      logClientError("EmployeeSettingsPage.notifications", err);
      toast.error(toUserFriendlyMessage(err, { audience: "employee" }));
    } finally {
      setNotifSaving(false);
    }
  };

  const handleAvatar = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file) return;
    const check = validateImageFileForUpload(file);
    if (!check.ok) {
      toast.error(toUserFriendlyMessage(new Error(check.message), { audience: "employee" }));
      return;
    }
    setUploading(true);
    try {
      const { avatar } = await uploadEmployeeAvatar(file);
      const base = avatar.split("?")[0];
      // A stored URL the app will not render (API-disk path in production) means the photo would
      // never appear: say so instead of confirming.
      if (!resolveMediaUrl(base)) {
        logClientError("EmployeeSettingsPage.avatarUnrenderable", new Error(`unrenderable avatar url: ${base}`));
        toast.error(t("employee.settings.toastPhotoNotShown"));
        return;
      }
      updateUser({ avatar: `${base}?v=${Date.now()}` });
      toast.success(t("employee.settings.toastPhotoUpdated"));
    } catch (err) {
      logClientError("EmployeeSettingsPage", err);
      toast.error(toUserFriendlyMessage(err, { audience: "employee" }));
    } finally {
      setUploading(false);
    }
  };

  const closePasswordForm = () => {
    setPasswordOpen(false);
    setCurrentPw("");
    setNewPw("");
  };

  const handleChangePassword = async () => {
    if (!isPasswordStrong(newPw)) {
      toast.error(t("employee.settings.toastPasswordWeak"));
      return;
    }
    setPasswordSaving(true);
    try {
      await changePasswordAPI(currentPw, newPw);
      closePasswordForm();
      toast.success(t("employee.settings.toastPasswordUpdated"));
    } catch (err) {
      logClientError("EmployeeSettingsPage", err);
      toast.error(toUserFriendlyMessage(err, { audience: "employee" }));
    } finally {
      setPasswordSaving(false);
    }
  };

  const handleDownload = async () => {
    try {
      await downloadMyDataExport();
      toast.success(t("employee.settings.toastDownloadStarted"));
    } catch (err) {
      logClientError("EmployeeSettingsPage", err);
      toast.error(t("employee.settings.toastDownloadFailed"));
    }
  };

  const handleDeleteAccount = async () => {
    try {
      await deleteMyEmployeeAccount();
      logout();
      navigate("/", { replace: true });
      toast.success(t("employee.settings.toastAccountDeleted"));
    } catch (err) {
      logClientError("EmployeeSettingsPage", err);
      toast.error(t("employee.settings.toastDeleteFailed"));
    }
  };

  const checklist = getPasswordChecklist(newPw);
  const strength = getPasswordStrength(newPw);

  const isInitialSettingsLoad = loading && !name && !businessName;

  if (!user || user.role !== "employee") {
    return null;
  }

  if (payoutConnect === "return" || payoutConnect === "refresh") {
    const next = new URLSearchParams();
    next.set("payoutConnect", payoutConnect);
    return <Navigate to={`/employee/payouts?${next.toString()}`} replace />;
  }

  const venueName = businessName || t("dashboard.venueDashboardFallback");
  const displayName = savedProfile.name || user.name || t("employee.settings.you");

  const notificationRows: {
    id: string;
    title: string;
    desc: string;
    aria: string;
    checked: boolean;
    onChange: (next: boolean) => void;
  }[] = [
    {
      id: "tip-inapp-n",
      title: t("employee.settings.tipInAppTitle"),
      desc: t("employee.settings.tipInAppDesc"),
      aria: t("employee.settings.ariaTipInApp"),
      checked: tipInApp,
      onChange: (next) => void persistNotification({ tipInAppNotifications: next }, setTipInApp, tipInApp, next),
    },
    {
      id: "tip-push-n",
      title: t("employee.settings.tipPushTitle"),
      desc: t("employee.settings.tipPushDesc"),
      aria: t("employee.settings.ariaTipPush"),
      checked: tipPush,
      onChange: (next) => void persistNotification({ tipPushNotifications: next }, setTipPush, tipPush, next),
    },
    {
      id: "tip-mail-n",
      title: t("employee.settings.tipEmailTitle"),
      desc: t("employee.settings.tipEmailDesc"),
      aria: t("employee.settings.ariaTipEmail"),
      checked: tipEmail,
      onChange: (next) => void persistNotification({ tipEmailNotifications: next }, setTipEmail, tipEmail, next),
    },
  ];

  const passwordChecks = [
    { key: "minLength", label: t("employee.settings.pwMinLength"), met: checklist.minLength },
    { key: "upper", label: t("employee.settings.pwUpper"), met: checklist.hasUppercase },
    { key: "lower", label: t("employee.settings.pwLower"), met: checklist.hasLowercase },
    { key: "num", label: t("employee.settings.pwNumber"), met: checklist.hasNumber },
    { key: "spec", label: t("employee.settings.pwSpecial"), met: checklist.hasSpecial },
  ];

  return (
    <div className={cn(employeeUi.page, "employee-settings-page")}>
      <div className={cn(employeeUi.pageInner, "dashboard-page-narrow mx-auto max-w-2xl")}>
        <EmployeePageHeader
          kicker={t("employee.settings.kicker")}
          title={t("employee.settings.title")}
          description={t("employee.settings.pageLead")}
          backAriaLabel={t("employee.notifications.backAria")}
        />

        {isInitialSettingsLoad ? (
          <div className="mx-auto max-w-2xl">
            <EmployeeSettingsFormSkeleton />
          </div>
        ) : (
          <div className="ct-es">
            <div className="ct-es-content">
              {/* Identity: who you are at which venue, and your photo. */}
              <div className="ct-es-identity">
                <div className="ct-es-identity__photo">
                  <EmployeeProfilePhoto
                    key={user.avatar ?? "none"}
                    src={user.avatar}
                    displayName={displayName}
                    className="h-[4.5rem] w-[4.5rem] sm:h-20 sm:w-20"
                  />
                  <button
                    type="button"
                    className="ct-es-identity__camera"
                    onClick={() => photoInputRef.current?.click()}
                    disabled={uploading}
                    tabIndex={-1}
                    aria-hidden
                  >
                    {uploading ? (
                      <Loader2 className="h-4 w-4 animate-spin" aria-hidden />
                    ) : (
                      <Camera className="h-4 w-4" aria-hidden />
                    )}
                  </button>
                </div>
                <div className="ct-es-identity__text">
                  <p className="ct-es-identity__name">{displayName}</p>
                  {user.email ? <p className="ct-es-identity__email">{user.email}</p> : null}
                  <p className="ct-es-identity__venue">
                    {t("shell.drawer.employeeWorkspace")} · {venueName}
                  </p>
                </div>
                <div className="ct-es-identity__action">
                  <Button
                    type="button"
                    variant="outline"
                    className={cn(employeeUi.btnSecondary, "ct-es-btn")}
                    onClick={() => photoInputRef.current?.click()}
                    disabled={uploading}
                  >
                    {uploading ? t("employee.settings.uploading") : t("employee.settings.changePhoto")}
                  </Button>
                </div>
                <p className="ct-es-identity__hint">{t("employee.settings.photoHint")}</p>
                <input
                  ref={photoInputRef}
                  type="file"
                  accept="image/jpeg,image/png,image/gif,image/webp,image/heic,image/heif,image/avif,.heic,.heif"
                  className="hidden"
                  onChange={handleAvatar}
                  disabled={uploading}
                  tabIndex={-1}
                  aria-hidden
                />
              </div>

              <SettingsPanel
                id="profile"
                icon={UserRound}
                title={t("employee.settings.profileSection")}
                lead={t("employee.settings.profileLead")}
                footer={
                  <>
                    <p className={cn("ct-es-footer__status", profileDirty && "ct-es-footer__status--dirty")} aria-live="polite">
                      {profileDirty ? t("employee.settings.unsavedChanges") : t("employee.settings.allSaved")}
                    </p>
                    <div className="ct-es-footer__actions">
                      {profileDirty ? (
                        <Button type="button" variant="ghost" className="ct-es-btn" onClick={discardProfile} disabled={saving}>
                          {t("employee.settings.discard")}
                        </Button>
                      ) : null}
                      <Button
                        type="button"
                        onClick={handleSaveProfile}
                        disabled={saving || !profileDirty || nameMissing}
                        className={cn(employeeUi.btnPrimary, "ct-es-btn")}
                      >
                        {saving ? t("employee.settings.saving") : t("employee.settings.saveProfile")}
                      </Button>
                    </div>
                  </>
                }
              >
                <div className="ct-es-field">
                  <Label htmlFor="emp-name">{t("employee.settings.labelName")}</Label>
                  <Input
                    id="emp-name"
                    value={name}
                    autoComplete="name"
                    aria-invalid={nameMissing || undefined}
                    onChange={(e) => setName(e.target.value)}
                  />
                </div>
                <div className="ct-es-field">
                  <Label htmlFor="emp-bio">{t("employee.settings.labelBio")}</Label>
                  <textarea
                    id="emp-bio"
                    value={bio}
                    onChange={(e) => setBio(e.target.value)}
                    rows={3}
                    placeholder={t("employee.settings.bioPlaceholder")}
                    className="ct-es-textarea"
                  />
                  <p className="ct-es-field__hint">{t("employee.settings.bioHint")}</p>
                </div>
                <div className="ct-es-field">
                  <Label htmlFor="emp-goal">{t("employee.settings.labelMonthlyGoal")}</Label>
                  <div className="ct-es-money">
                    <span className="ct-es-money__prefix" aria-hidden>
                      €
                    </span>
                    <Input
                      id="emp-goal"
                      type="number"
                      inputMode="decimal"
                      min={0}
                      step="0.01"
                      value={monthlyGoal}
                      onChange={(e) => setMonthlyGoal(e.target.value)}
                      placeholder={t("employee.settings.placeholderGoal")}
                      className="pl-8"
                    />
                  </div>
                  <p className="ct-es-field__hint">
                    {t("employee.settings.goalHint")}{" "}
                    <Link to="/employee/tip-goals" className="ct-es-link">
                      {t("dashboardNav.employee.tipGoals")}
                    </Link>
                  </p>
                </div>
              </SettingsPanel>

              <SettingsPanel
                id="notifications"
                icon={Bell}
                title={t("employee.settings.prefsSection")}
                lead={t("employee.settings.prefsHint")}
                busy={notifSaving}
              >
                <p className="ct-es-group-label">{t("employee.settings.tipAlertsGroup")}</p>
                <div className="ct-es-rows">
                  {notificationRows.map((row) => (
                    <SettingsRow
                      key={row.id}
                      htmlFor={row.id}
                      title={row.title}
                      description={row.desc}
                      control={
                        <Switch
                          id={row.id}
                          checked={row.checked}
                          disabled={notifSaving}
                          aria-label={row.aria}
                          onCheckedChange={row.onChange}
                        />
                      }
                    />
                  ))}
                </div>
                <p className="ct-es-group-label">{t("employee.settings.accountAlertsGroup")}</p>
                <div className="ct-es-rows">
                  <SettingsRow
                    htmlFor="push-n"
                    title={t("employee.settings.pushNotif")}
                    description={t("employee.settings.pushNotifHint")}
                    control={
                      <Switch
                        id="push-n"
                        checked={pushNotif}
                        disabled={notifSaving}
                        aria-label={t("employee.settings.ariaAccountPush")}
                        onCheckedChange={(next) => {
                          void persistNotification({ pushNotifications: next }, setPushNotif, pushNotif, next);
                        }}
                      />
                    }
                  />
                </div>
              </SettingsPanel>

              <SettingsPanel
                id="preferences"
                icon={Palette}
                title={t("employee.settings.displayPrefsSection")}
                lead={t("employee.settings.displayPrefsHint")}
              >
                <div className="ct-es-theme">
                  <ThemeAppearanceControl variant="inline" />
                </div>
                <div className="ct-es-rows">
                  <SettingsRow
                    htmlFor="employee-settings-language"
                    title={t("employee.settings.languageLabel")}
                    control={
                      <Select
                        value={i18n.language?.startsWith("de") ? "de" : "en"}
                        onValueChange={(lng) => {
                          void changeAppLanguage(lng as AppLanguage);
                        }}
                      >
                        <SelectTrigger id="employee-settings-language" className="ct-es-select">
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                          <SelectItem value="en">{t("business.settings.language.en")}</SelectItem>
                          <SelectItem value="de">{t("business.settings.language.de")}</SelectItem>
                        </SelectContent>
                      </Select>
                    }
                  />
                </div>
              </SettingsPanel>

              <SettingsPanel
                id="security"
                icon={ShieldCheck}
                title={t("employee.settings.securitySection")}
                lead={t("employee.settings.securityLead")}
              >
                <div className="ct-es-rows">
                  <div className={cn("ct-es-row ct-es-row--stack", passwordOpen && "ct-es-row--open")}>
                    <div className="ct-es-row__split">
                      <div className="ct-es-row__text">
                        <p className="ct-es-row__title">{t("employee.settings.passwordRowTitle")}</p>
                        <p className="ct-es-row__desc">{t("employee.settings.passwordRowDesc")}</p>
                      </div>
                      {!passwordOpen ? (
                        <Button
                          type="button"
                          variant="outline"
                          className={cn(employeeUi.btnSecondary, "ct-es-btn")}
                          onClick={() => setPasswordOpen(true)}
                          aria-expanded={false}
                          aria-controls="employee-settings-password-form"
                        >
                          {t("employee.settings.changePassword")}
                        </Button>
                      ) : null}
                    </div>
                    {passwordOpen ? (
                      <form
                        id="employee-settings-password-form"
                        className="ct-es-password"
                        onSubmit={(e) => {
                          e.preventDefault();
                          void handleChangePassword();
                        }}
                      >
                        <PasswordField
                          id="cur-pw"
                          label={t("employee.settings.currentPassword")}
                          value={currentPw}
                          onChange={setCurrentPw}
                          autoComplete="current-password"
                          toggleLabel={t("employee.settings.toggleVisibility")}
                        />
                        <div>
                          <PasswordField
                            id="new-pw"
                            label={t("employee.settings.newPassword")}
                            value={newPw}
                            onChange={setNewPw}
                            autoComplete="new-password"
                            toggleLabel={t("employee.settings.toggleVisibility")}
                          />
                          <div className="employee-password-meter ct-es-meter" aria-hidden>
                            <div
                              className="h-full transition-all"
                              style={{
                                width: `${strength.score}%`,
                                backgroundColor:
                                  strength.strength === "strong"
                                    ? "hsl(var(--chart-2, 142 46% 42%))"
                                    : strength.strength === "fair"
                                      ? "hsl(var(--muted-foreground))"
                                      : "hsl(var(--destructive))",
                              }}
                            />
                          </div>
                          <ul className="ct-es-checklist">
                            {passwordChecks.map(({ key, label, met }) => (
                              <li key={key} className={met ? "is-met" : undefined}>
                                <Check className="h-3.5 w-3.5 shrink-0" aria-hidden />
                                {label}
                              </li>
                            ))}
                          </ul>
                        </div>
                        <div className="ct-es-footer__actions">
                          <Button type="button" variant="ghost" className="ct-es-btn" onClick={closePasswordForm} disabled={passwordSaving}>
                            {t("employee.settings.dialogCancel")}
                          </Button>
                          <Button
                            type="submit"
                            disabled={!currentPw || !newPw || passwordSaving}
                            className={cn(employeeUi.btnPrimary, "ct-es-btn")}
                          >
                            {passwordSaving ? t("employee.settings.saving") : t("employee.settings.updatePassword")}
                          </Button>
                        </div>
                      </form>
                    ) : null}
                  </div>
                </div>
                <div className="ct-es-linked">
                  <p className="ct-es-group-label">{t("employee.settings.signInMethods")}</p>
                  <div className="ct-es-linked__body">
                    <LinkedOAuthAccountsSection />
                  </div>
                </div>
              </SettingsPanel>

              <SettingsPanel
                id="privacy"
                icon={KeyRound}
                title={t("employee.settings.privacySection")}
                lead={t("employee.settings.privacyLead")}
              >
                <div className="ct-es-rows">
                  <SettingsRow
                    title={t("employee.settings.downloadMyData")}
                    description={t("employee.settings.downloadDesc")}
                    control={
                      <Button
                        type="button"
                        variant="outline"
                        onClick={handleDownload}
                        className={cn(employeeUi.btnSecondary, "ct-es-btn")}
                      >
                        <Download className="h-4 w-4" aria-hidden />
                        {t("employee.settings.downloadAction")}
                      </Button>
                    }
                  />
                  <SettingsRow
                    tone="danger"
                    title={t("employee.settings.deleteAccount")}
                    description={t("employee.settings.deleteDesc")}
                    control={
                      <AlertDialog>
                        <AlertDialogTrigger asChild>
                          <Button type="button" variant="outline" className="ct-es-btn ct-es-btn--danger">
                            <Trash2 className="h-4 w-4" aria-hidden />
                            {t("employee.settings.deleteAction")}
                          </Button>
                        </AlertDialogTrigger>
                        <AlertDialogContent>
                          <AlertDialogHeader>
                            <AlertDialogTitle>{t("employee.settings.deleteConfirmTitle")}</AlertDialogTitle>
                            <AlertDialogDescription>{t("employee.settings.deleteConfirmDesc")}</AlertDialogDescription>
                          </AlertDialogHeader>
                          <AlertDialogFooter>
                            <AlertDialogCancel>{t("employee.settings.dialogCancel")}</AlertDialogCancel>
                            <AlertDialogAction onClick={handleDeleteAccount} className="bg-destructive text-destructive-foreground">
                              {t("employee.settings.deletePermanently")}
                            </AlertDialogAction>
                          </AlertDialogFooter>
                        </AlertDialogContent>
                      </AlertDialog>
                    }
                  />
                </div>
              </SettingsPanel>

            </div>
          </div>
        )}
      </div>
    </div>
  );
}

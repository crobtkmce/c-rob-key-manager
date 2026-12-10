import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogFooter,
  DialogDescription,
} from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { useAuth } from "@/hooks/useAuth";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { Search, Trash2, UserPlus, ShieldAlert, Pencil } from "lucide-react";
import { Card, CardHeader, CardTitle, CardContent } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { useState } from "react";
import { format } from "date-fns";
import { supabase } from "@/lib/supabase";
import { toast } from "sonner";

async function extractFnError(error: any, fallback: string): Promise<string> {
  let msg = error?.message || fallback;
  try {
    const ctx = await error?.context?.json?.();
    if (ctx?.error) msg = ctx.error;
  } catch {
    // ignore
  }
  return msg;
}

function formatValidPhone(phone: unknown): string {
  if (typeof phone !== "string") return "Not Added";
  const trimmed = phone.trim();
  if (!trimmed || trimmed.includes("@")) return "Not Added";
  const digits = trimmed.replace(/\D/g, "");
  if (digits.length < 7) return "Not Added";
  return trimmed;
}

export function UsersSection({ filterRole, title }: { filterRole?: string; title?: string } = {}) {
  const { user, role } = useAuth();
  const queryClient = useQueryClient();
  const [search, setSearch] = useState("");
  const [addOpen, setAddOpen] = useState(false);
  const [newEmail, setNewEmail] = useState("");
  const [newName, setNewName] = useState("");
  const [newPhone, setNewPhone] = useState("");
  const [newUserRole, setNewUserRole] = useState(filterRole || "member");
  const [addError, setAddError] = useState("");
  const [deleteConfirm, setDeleteConfirm] = useState<{
    userId: string;
    userName: string;
    email: string;
    targetRole: string;
  } | null>(null);
  const [roleConfirm, setRoleConfirm] = useState<{
    userId: string;
    newRole: string;
    userName: string;
    currentRole: string;
  } | null>(null);
  const [editContact, setEditContact] = useState<{
    userId: string;
    userName: string;
    email: string;
    hadExistingPhone: boolean;
    phoneInput: string;
  } | null>(null);
  const [editContactError, setEditContactError] = useState("");

  if (role !== "admin") {
    return (
      <Card className="panel border-destructive/30">
        <CardContent className="flex items-center gap-3 py-8 text-destructive">
          <ShieldAlert className="size-5 shrink-0" />
          <div>
            <p className="font-semibold">Access Denied</p>
            <p className="text-sm text-muted-foreground">
              Member, ExeCom, and Admin management is restricted to Administrators only.
            </p>
          </div>
        </CardContent>
      </Card>
    );
  }

  const targetRoleLabel =
    filterRole === "admin" ? "Admin" : filterRole === "execom" ? "ExeCom" : "Member";

  const { data: users, isLoading } = useQuery({
    queryKey: ["admin_users", filterRole],
    staleTime: 5 * 60 * 1000,
    queryFn: async () => {
      if (!supabase) throw new Error("No supabase");
      let query = supabase.from("profiles").select("*").order("created_at", { ascending: false });
      if (filterRole) {
        query = query.eq("role", filterRole);
      }
      const { data, error } = await query;
      if (error) throw error;
      return data || [];
    },
  });

  const addUser = useMutation({
    mutationFn: async () => {
      const normalizedEmail = newEmail.trim().toLowerCase();
      if (!/^[^\s@]+@tkmce\.ac\.in$/i.test(normalizedEmail)) {
        throw new Error("Please enter a valid @tkmce.ac.in email address.");
      }
      const { data, error } = await supabase!.functions.invoke("admin-user-management", {
        body: {
          action: "add_user",
          email: normalizedEmail,
          full_name: newName.trim() || undefined,
          phone: newPhone.trim() || undefined,
          role: filterRole || newUserRole,
        },
      });
      if (error) throw new Error(await extractFnError(error, "Failed to add user"));
      if (data?.error) throw new Error(data.error);
      return data;
    },
    onSuccess: (data) => {
      queryClient.invalidateQueries({ queryKey: ["admin_users"] });
      queryClient.invalidateQueries({ queryKey: ["admin_users_count"] });
      queryClient.invalidateQueries({ queryKey: ["admin_execom_count"] });
      queryClient.invalidateQueries({ queryKey: ["admin_activity_logs"] });
      setAddOpen(false);
      setNewEmail("");
      setNewName("");
      setNewPhone("");
      setAddError("");
      toast.success(data?.message || `${targetRoleLabel} added successfully`);
    },
    onError: (e: any) => setAddError(e.message || "Failed to add user"),
  });

  const deleteUser = useMutation({
    mutationFn: async (userId: string) => {
      if (user && userId === user.id) throw new Error("You cannot delete your own account.");
      const { data, error } = await supabase!.functions.invoke("admin-user-management", {
        body: {
          action: "delete_user",
          target_user_id: userId,
        },
      });
      if (error) throw new Error(await extractFnError(error, "Failed to delete user"));
      if (data?.error) throw new Error(data.error);
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["admin_users"] });
      queryClient.invalidateQueries({ queryKey: ["admin_users_count"] });
      queryClient.invalidateQueries({ queryKey: ["admin_execom_count"] });
      queryClient.invalidateQueries({ queryKey: ["admin_activity_logs"] });
      setDeleteConfirm(null);
      toast.success("User successfully deleted");
    },
    onError: (e: any) => toast.error(e.message || "Failed to delete user"),
  });

  const updateRole = useMutation({
    mutationFn: async ({ userId, newRole }: { userId: string; newRole: string }) => {
      if (user && userId === user.id) throw new Error("You cannot change your own role.");
      const { error } = await supabase!.rpc("admin_update_user_role", {
        target_user_id: userId,
        new_role: newRole,
      });
      if (error) throw error;
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["admin_users"] });
      queryClient.invalidateQueries({ queryKey: ["admin_users_count"] });
      queryClient.invalidateQueries({ queryKey: ["admin_execom_count"] });
      queryClient.invalidateQueries({ queryKey: ["admin_activity_logs"] });
      setRoleConfirm(null);
      toast.success("User role updated");
    },
    onError: (e: any) => toast.error(e.message),
  });

  const updateContact = useMutation({
    mutationFn: async () => {
      if (!editContact) throw new Error("No user selected.");
      const trimmed = editContact.phoneInput.trim();
      if (trimmed === "") {
        if (!editContact.hadExistingPhone) {
          throw new Error("Please enter a valid 10-digit mobile number.");
        }
      } else if (!/^\d{10}$/.test(trimmed)) {
        throw new Error("Mobile number must contain exactly 10 digits (0-9 only).");
      }

      const { data, error } = await supabase!.functions.invoke("admin-user-management", {
        body: {
          action: "update_contact",
          target_user_id: editContact.userId,
          phone: trimmed,
        },
      });
      if (error) throw new Error(await extractFnError(error, "Failed to update contact"));
      if (data?.error) throw new Error(data.error);
      return data;
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["admin_users"] });
      queryClient.invalidateQueries({ queryKey: ["admin_activity_logs"] });
      setEditContact(null);
      setEditContactError("");
      toast.success("Contact number updated");
    },
    onError: (e: any) => setEditContactError(e.message || "Failed to update contact"),
  });

  const filteredUsers =
    users?.filter(
      (u: any) =>
        u.full_name?.toLowerCase().includes(search.toLowerCase()) ||
        u.email?.toLowerCase().includes(search.toLowerCase()),
    ) || [];

  return (
    <>
      <Card className="panel fade-up">
        <CardHeader className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
          <CardTitle>{title || "Member Management"}</CardTitle>
          <div className="flex flex-wrap items-center gap-2">
            <div className="relative w-full sm:w-64">
              <Search className="absolute left-2.5 top-2.5 size-4 text-muted-foreground" />
              <Input
                placeholder="Search name or email..."
                className="pl-8"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
              />
            </div>
            <Button
              size="sm"
              onClick={() => {
                setAddError("");
                setNewUserRole(filterRole || "member");
                setAddOpen(true);
              }}
            >
              <UserPlus className="mr-1.5 size-4" />
              Add {targetRoleLabel}
            </Button>
          </div>
        </CardHeader>
        <CardContent>
          <div className="overflow-x-auto bg-card/20 rounded-md border border-border/30">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Name</TableHead>
                  <TableHead>Email</TableHead>
                  <TableHead>Contact</TableHead>
                  <TableHead>Joined</TableHead>
                  <TableHead>Role</TableHead>
                  <TableHead className="text-right">Actions</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {isLoading ? (
                  <TableRow className="animate-pulse">
                    <TableCell colSpan={6} className="text-center h-24">
                      Loading {targetRoleLabel.toLowerCase()}s...
                    </TableCell>
                  </TableRow>
                ) : filteredUsers.length === 0 ? (
                  <TableRow>
                    <TableCell colSpan={6} className="text-center h-24 text-muted-foreground">
                      No {targetRoleLabel.toLowerCase()}s found
                    </TableCell>
                  </TableRow>
                ) : (
                  filteredUsers.map((u: any) => {
                    const isSelf = u.id === user?.id;
                    const isOnlyAdmin = filterRole === "admin" && (users?.length ?? 0) <= 1;
                    return (
                      <TableRow key={u.id}>
                        <TableCell>
                          <div className="font-medium">
                            {typeof u.full_name === "string" && u.full_name.trim()
                              ? u.full_name.trim()
                              : "Unnamed User"}
                          </div>
                        </TableCell>
                        <TableCell>
                          <div className="text-sm">{u.email || "�"}</div>
                        </TableCell>
                        <TableCell>
                          <div className="flex items-center gap-2">
                            <span
                              className={
                                formatValidPhone(u.phone) === "Not Added"
                                  ? "text-xs text-muted-foreground italic"
                                  : "text-sm text-muted-foreground"
                              }
                            >
                              {formatValidPhone(u.phone)}
                            </span>
                            <Button
                              variant="ghost"
                              size="sm"
                              className="h-7 px-2 text-xs text-primary hover:bg-primary/10"
                              onClick={() => {
                                const existing = formatValidPhone(u.phone);
                                const hasExisting = existing !== "Not Added";
                                setEditContactError("");
                                setEditContact({
                                  userId: u.id,
                                  userName: u.full_name || u.email || "User",
                                  email: u.email || "",
                                  hadExistingPhone: hasExisting,
                                  phoneInput: hasExisting ? existing.replace(/\D/g, "") : "",
                                });
                              }}
                            >
                              <Pencil className="size-3 mr-1" />
                              Edit Contact
                            </Button>
                          </div>
                        </TableCell>
                        <TableCell className="text-sm text-muted-foreground">
                          {format(new Date(u.created_at), "MMM d, yyyy")}
                        </TableCell>
                        <TableCell>
                          <Select
                            value={u.role}
                            onValueChange={(val) => {
                              if (val !== u.role) {
                                setRoleConfirm({
                                  userId: u.id,
                                  newRole: val,
                                  userName: u.full_name || u.email || "User",
                                  currentRole: u.role,
                                });
                              }
                            }}
                            disabled={isSelf || updateRole.isPending}
                          >
                            <SelectTrigger className="w-[120px] h-8 text-xs font-semibold">
                              <SelectValue />
                            </SelectTrigger>
                            <SelectContent>
                              <SelectItem value="member">Member</SelectItem>
                              <SelectItem value="execom">ExeCom</SelectItem>
                              <SelectItem value="admin">Admin</SelectItem>
                            </SelectContent>
                          </Select>
                        </TableCell>
                        <TableCell className="text-right">
                          <Button
                            variant="ghost"
                            size="sm"
                            className="h-8 px-2 text-destructive hover:bg-destructive/10 hover:text-destructive"
                            disabled={isSelf || isOnlyAdmin || deleteUser.isPending}
                            title={
                              isSelf
                                ? "Cannot delete your own account"
                                : isOnlyAdmin
                                  ? "Cannot remove the last active administrator"
                                  : `Delete ${targetRoleLabel}`
                            }
                            onClick={() =>
                              setDeleteConfirm({
                                userId: u.id,
                                userName: u.full_name || u.email || "User",
                                email: u.email || "",
                                targetRole: u.role,
                              })
                            }
                          >
                            <Trash2 className="size-4" />
                          </Button>
                        </TableCell>
                      </TableRow>
                    );
                  })
                )}
              </TableBody>
            </Table>
          </div>
        </CardContent>
      </Card>

      <Dialog open={addOpen} onOpenChange={(open) => !open && setAddOpen(false)}>
        <DialogContent className="border-sidebar-border bg-card/95 backdrop-blur-xl">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              <UserPlus className="size-5 text-primary" />
              Add {targetRoleLabel}
            </DialogTitle>
            <DialogDescription>
              Add a new {targetRoleLabel.toLowerCase()} or assign an existing registered TKMCE user
              to the {targetRoleLabel} role.
            </DialogDescription>
          </DialogHeader>
          <div className="grid gap-4 py-3">
            <div className="grid gap-1.5">
              <Label htmlFor="add-user-email">TKMCE Email Address *</Label>
              <Input
                id="add-user-email"
                type="email"
                placeholder="name@tkmce.ac.in"
                value={newEmail}
                onChange={(e) => {
                  setNewEmail(e.target.value);
                  if (addError) setAddError("");
                }}
              />
            </div>
            <div className="grid gap-1.5">
              <Label htmlFor="add-user-name">Full Name (optional for existing users)</Label>
              <Input
                id="add-user-name"
                placeholder="Full Name"
                value={newName}
                onChange={(e) => setNewName(e.target.value)}
              />
            </div>
            <div className="grid gap-1.5">
              <Label htmlFor="add-user-phone">Phone (optional)</Label>
              <Input
                id="add-user-phone"
                placeholder="+91 ..."
                value={newPhone}
                onChange={(e) => setNewPhone(e.target.value)}
              />
            </div>
            {addError && <p className="text-sm text-destructive">{addError}</p>}
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setAddOpen(false)} disabled={addUser.isPending}>
              Cancel
            </Button>
            <Button onClick={() => addUser.mutate()} disabled={addUser.isPending}>
              {addUser.isPending ? "Saving..." : `Add ${targetRoleLabel}`}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={!!roleConfirm} onOpenChange={(open) => !open && setRoleConfirm(null)}>
        <DialogContent className="border-sidebar-border bg-card/95 backdrop-blur-xl">
          <DialogHeader>
            <DialogTitle>Confirm Role Change</DialogTitle>
            <DialogDescription className="pt-3">
              Are you sure you want to change this user's role?
              <div className="mt-4 p-3 bg-muted/50 rounded-md space-y-2 text-sm text-foreground">
                <p>
                  <span className="text-muted-foreground font-medium">User:</span>{" "}
                  {roleConfirm?.userName}
                </p>
                <p>
                  <span className="text-muted-foreground font-medium">Current role:</span>{" "}
                  <span className="uppercase font-bold text-muted-foreground">
                    {roleConfirm?.currentRole}
                  </span>
                </p>
                <p>
                  <span className="text-muted-foreground font-medium">New role:</span>{" "}
                  <span className="uppercase font-bold text-primary">{roleConfirm?.newRole}</span>
                </p>
              </div>
              <p className="mt-4 text-xs text-muted-foreground">
                This change will be saved permanently in Supabase until an authorized Admin changes
                it again.
              </p>
            </DialogDescription>
          </DialogHeader>
          <DialogFooter className="mt-4">
            <Button
              variant="outline"
              onClick={() => setRoleConfirm(null)}
              disabled={updateRole.isPending}
            >
              Cancel
            </Button>
            <Button
              className="bg-primary text-primary-foreground hover:bg-primary/90"
              onClick={() => {
                if (roleConfirm) {
                  updateRole.mutate({ userId: roleConfirm.userId, newRole: roleConfirm.newRole });
                }
              }}
              disabled={updateRole.isPending}
            >
              {updateRole.isPending ? "Updating..." : "Confirm Change"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={!!deleteConfirm} onOpenChange={(open) => !open && setDeleteConfirm(null)}>
        <DialogContent className="border-sidebar-border bg-card/95 backdrop-blur-xl">
          <DialogHeader>
            <DialogTitle className="text-destructive flex items-center gap-2">
              <Trash2 className="h-5 w-5" />
              Delete Member
            </DialogTitle>
            <DialogDescription className="pt-3">
              Are you sure you want to permanently delete this member?
              <div className="mt-4 p-3 bg-destructive/10 border border-destructive/20 rounded-md space-y-2 text-sm text-foreground">
                <p>
                  <span className="text-muted-foreground font-medium">Name:</span>{" "}
                  {deleteConfirm?.userName}
                </p>
                <p>
                  <span className="text-muted-foreground font-medium">Email:</span>{" "}
                  {deleteConfirm?.email || "N/A"}
                </p>
                <p className="font-mono text-xs mt-2 pt-2 border-t border-destructive/10">
                  <span className="text-muted-foreground font-sans font-medium">Account ID:</span>{" "}
                  {deleteConfirm?.userId}
                </p>
                {deleteConfirm?.email.startsWith("test_") && (
                  <p className="font-mono text-xs text-warning bg-warning/10 p-1 rounded mt-1">
                    ⚠️ Flagged as Synthetic Test Data
                  </p>
                )}
              </div>
              <p className="mt-4 text-xs font-bold text-destructive">
                Warning: This action cannot be undone.
              </p>
              <p className="mt-1 text-[11px] text-muted-foreground">
                All existing booking requests, handover records, and activity logs for this user
                will be preserved for auditing.
              </p>
            </DialogDescription>
          </DialogHeader>
          <DialogFooter className="mt-4">
            <Button
              variant="outline"
              onClick={() => setDeleteConfirm(null)}
              disabled={deleteUser.isPending}
            >
              Cancel
            </Button>
            <Button
              className="bg-destructive text-destructive-foreground hover:bg-destructive/90"
              onClick={() => {
                if (deleteConfirm) {
                  deleteUser.mutate(deleteConfirm.userId);
                }
              }}
              disabled={deleteUser.isPending}
            >
              {deleteUser.isPending ? "Deleting..." : "Delete Permanently"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={!!editContact} onOpenChange={(open) => !open && setEditContact(null)}>
        <DialogContent className="sm:max-w-md border-sidebar-border bg-card/95 backdrop-blur-xl">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              <Pencil className="size-4 text-primary" />
              Edit Contact
            </DialogTitle>
            <DialogDescription>
              Update mobile number for <strong>{editContact?.userName}</strong>
            </DialogDescription>
          </DialogHeader>
          <div className="grid gap-3 py-3">
            <div className="grid gap-1.5">
              <Label htmlFor="edit-contact-phone">Mobile Number (10 digits)</Label>
              <Input
                id="edit-contact-phone"
                type="tel"
                inputMode="numeric"
                maxLength={10}
                placeholder="9876543210"
                value={editContact?.phoneInput ?? ""}
                onChange={(e) => {
                  const digitsOnly = e.target.value.replace(/\D/g, "").slice(0, 10);
                  setEditContact((prev) => (prev ? { ...prev, phoneInput: digitsOnly } : prev));
                  if (editContactError) setEditContactError("");
                }}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && !updateContact.isPending) {
                    updateContact.mutate();
                  }
                }}
              />
              {editContact?.hadExistingPhone && (
                <p className="text-xs text-muted-foreground">
                  Leave empty and save to clear the existing mobile number.
                </p>
              )}
              {editContactError && <p className="text-sm text-destructive">{editContactError}</p>}
            </div>
          </div>
          <DialogFooter>
            <Button
              variant="outline"
              onClick={() => setEditContact(null)}
              disabled={updateContact.isPending}
            >
              Cancel
            </Button>
            <Button
              onClick={() => updateContact.mutate()}
              disabled={
                updateContact.isPending ||
                (!editContact?.hadExistingPhone && (editContact?.phoneInput.trim().length ?? 0) === 0)
              }
            >
              {updateContact.isPending ? "Saving..." : "Save"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}
